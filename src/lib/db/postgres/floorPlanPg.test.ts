import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  MAX_PAYLOAD_BYTES,
  PAYLOAD_ENVELOPE_LENGTH,
  PAYLOAD_FORMAT_GZIP,
  PAYLOAD_FORMAT_NAME,
  compressPlanPayload,
  decompressPlanPayload,
  isCompressedPlanPayload,
} from "./floorPlanPg";

// The on-disk encoding for a floor plan.
//
// This codec is a copy of `src/lib/db/floorPlanCompression.ts` (which is going
// away with the SQLite layer), and the envelope is a DATA CONTRACT: a blob
// written by SQLite must inflate here and vice versa, so these tests pin the exact
// bytes rather than only asserting "round-trip works". The hostile-input cases
// matter because the stored row is untrusted — a truncated or hand-edited blob
// must read as "no plan", never as a crash or an out-of-memory.

/** Bytes that are not valid UTF-8, to prove this is binary and not text. */
const BINARY = new Uint8Array([0x00, 0xff, 0xfe, 0xc3, 0x28, 0x80, 0x01, 0x7f]);

describe("floor plan codec", () => {
  it("writes the documented 3-byte envelope in front of a gzip stream", () => {
    const compressed = compressPlanPayload(BINARY);

    // exact envelope: "NF" + gzip tag
    expect(Array.from(compressed.subarray(0, PAYLOAD_ENVELOPE_LENGTH))).toEqual([0x4e, 0x46, 0x01]);
    expect(PAYLOAD_FORMAT_GZIP).toBe(1);
    expect(PAYLOAD_FORMAT_NAME).toBe("gzip");

    // The body really is a gzip stream, so an independent reader (zlib here,
    // anything that speaks gzip in a migration) can read it.
    const body = compressed.subarray(PAYLOAD_ENVELOPE_LENGTH);
    expect(Array.from(gunzipSync(body))).toEqual(Array.from(BINARY));
  });

  it("round-trips binary bytes and the empty payload", () => {
    expect(Array.from(decompressPlanPayload(compressPlanPayload(BINARY)) ?? [])).toEqual(
      Array.from(BINARY)
    );
    expect(Array.from(decompressPlanPayload(compressPlanPayload(new Uint8Array(0))) ?? [])).toEqual(
      []
    );
  });

  it("recognises its own envelope without inflating", () => {
    expect(isCompressedPlanPayload(compressPlanPayload(BINARY))).toBe(true);
    // A plain payload is not an envelope — this is how a legacy row is detected.
    expect(isCompressedPlanPayload(BINARY)).toBe(false);
    expect(isCompressedPlanPayload(new Uint8Array([0x4e, 0x46]))).toBe(false);
  });

  it("compresses a repetitive plan substantially", () => {
    // A serialized plan is mostly repeated short token arrays, which is the whole
    // reason for the codec. A real 160x160 plan is ~90 KB -> <1 KB.
    const repetitive = new TextEncoder().encode(
      JSON.stringify(Array.from({ length: 4000 }, (_, i) => ["e", i % 16]))
    );
    const compressed = compressPlanPayload(repetitive);
    expect(compressed.length).toBeLessThan(repetitive.length / 10);
    expect(Array.from(decompressPlanPayload(compressed) ?? [])).toEqual(Array.from(repetitive));
  });

  it("returns null for an unknown format tag instead of guessing", () => {
    // A future codec (brotli, zstd) bumps the tag. This reader must refuse it
    // rather than treat the body as gzip and throw.
    const compressed = compressPlanPayload(BINARY);
    compressed[2] = 0x02;
    expect(decompressPlanPayload(compressed)).toBeNull();
  });

  it("returns null for a wrong magic, a short blob and a non-gzip body", () => {
    expect(
      decompressPlanPayload(new Uint8Array([0x00, 0x46, 0x01, ...new Array(40).fill(0)]))
    ).toBeNull();
    // Shorter than the envelope + gzip minimum: rejected before zlib is involved.
    expect(decompressPlanPayload(new Uint8Array([0x4e, 0x46, 0x01, 0x1f, 0x8b]))).toBeNull();
    expect(decompressPlanPayload(new Uint8Array())).toBeNull();

    // Valid magic and tag, body that is not gzip: the magic is a claim, the CRC
    // is the proof.
    const notGzip = new Uint8Array(40);
    notGzip.set([0x4e, 0x46, 0x01], 0);
    expect(decompressPlanPayload(notGzip)).toBeNull();
  });

  it("returns null for a truncated gzip body", () => {
    const compressed = compressPlanPayload(BINARY);
    // Chop the trailer: the body still starts with the gzip magic, so this must
    // fail inside zlib and be swallowed, not thrown.
    expect(decompressPlanPayload(compressed.subarray(0, compressed.length - 8))).toBeNull();
  });

  it("rejects a blob whose declared size is over the cap without inflating it", () => {
    // A gzip bomb: tiny input, enormous declared ISIZE. The trailer check rejects
    // it before zlib allocates anything.
    const bomb = compressPlanPayload(new Uint8Array(16));
    // ISIZE is the last 4 bytes, little-endian. Claim ~4 GB.
    const bodyEnd = bomb.length;
    bomb[bodyEnd - 4] = 0xff;
    bomb[bodyEnd - 3] = 0xff;
    bomb[bodyEnd - 2] = 0xff;
    bomb[bodyEnd - 1] = 0xff;
    expect(decompressPlanPayload(bomb)).toBeNull();
  });

  it("rejects a payload that actually inflates past the cap", () => {
    // The declared size is attacker-controlled, so the authoritative guard is
    // zlib's `maxOutputLength`. This blob honestly declares >8 MB and really does
    // inflate to it; it must be refused, and the check must not allocate 8 MB of
    // output into a returned value.
    const huge = new Uint8Array(MAX_PAYLOAD_BYTES + 1024); // zeros compress to a few KB
    const compressed = compressPlanPayload(huge);
    expect(compressed.length).toBeLessThan(64 * 1024);
    expect(decompressPlanPayload(compressed)).toBeNull();
  });

  it("rejects input that is not a Uint8Array", () => {
    expect(decompressPlanPayload("nope" as never)).toBeNull();
    expect(() => compressPlanPayload("nope" as never)).toThrow(TypeError);
  });
});
