import { describe, expect, it } from "vitest";
import sharp from "sharp";
import {
  AVATAR_MAX_EDGE,
  AVATAR_MAX_UPLOAD_BYTES,
  ImageRejectedError,
  resizeAvatar,
} from "./images";

/**
 * Profile-picture normalisation.
 *
 * These are the guarantees the application relies on: a stored avatar is bounded
 * in pixels and bytes, carries no metadata, and is always JPEG — regardless of
 * what the client sent. Every case below builds a real image with `sharp`, so the
 * decoder path under test is the one that runs in production.
 */

/** A noisy image: real photos do not compress, so neither should the fixture. */
async function photo(width: number, height: number, format: "jpeg" | "png" = "jpeg") {
  const channels = 3;
  const raw = Buffer.alloc(width * height * channels);
  // Deterministic noise: no random(), so a failure is reproducible.
  for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 37 + (i >> 8) * 11) % 256;
  const pipeline = sharp(raw, { raw: { width, height, channels } });
  return format === "png" ? pipeline.png().toBuffer() : pipeline.jpeg({ quality: 92 }).toBuffer();
}

describe("resizeAvatar", () => {
  it("bounds a large photo to the maximum edge", async () => {
    const source = await photo(2400, 1800);
    const result = await resizeAvatar(source);

    expect(Math.max(result.width, result.height)).toBeLessThanOrEqual(AVATAR_MAX_EDGE);
    // 4:3 in, 4:3 out — `fit: inside` must not letterbox or crop.
    expect(result.width / result.height).toBeCloseTo(2400 / 1800, 1);
    expect(result.width).toBe(AVATAR_MAX_EDGE);
    expect(result.height).toBe(Math.round((AVATAR_MAX_EDGE * 1800) / 2400));
  });

  it("shrinks the byte size by an order of magnitude", async () => {
    const source = await photo(2400, 2400);
    const result = await resizeAvatar(source);

    expect(source.byteLength).toBeGreaterThan(1_000_000);
    // The whole point of the feature: a phone photo must not be stored as sent.
    expect(result.sizeBytes).toBeLessThan(source.byteLength / 10);
    expect(result.sizeBytes).toBe(result.data.byteLength);
  });

  it("does not upscale a small image", async () => {
    const source = await photo(120, 90);
    const result = await resizeAvatar(source);

    // Blowing a 120 px thumbnail up to 512 would add bytes and detail alike.
    expect(result.width).toBe(120);
    expect(result.height).toBe(90);
  });

  it("always stores JPEG, even from a PNG upload", async () => {
    const png = await photo(600, 600, "png");
    const result = await resizeAvatar(png);

    expect(result.mimeType).toBe("image/jpeg");
    // Assert on the bytes, not just the label we return.
    const header = await sharp(result.data).metadata();
    expect(header.format).toBe("jpeg");
  });

  it("strips EXIF, including GPS, from the stored bytes", async () => {
    // A phone photo carries location. A gym must not accumulate where members live.
    const source = await sharp({
      create: { width: 900, height: 900, channels: 3, background: "#808080" },
    })
      .jpeg()
      .withExif({
        IFD0: { Copyright: "Test", Software: "VitestCam" },
        IFD3: { GPSLatitudeRef: "N", GPSLatitude: "37/1 59/1 0/1" },
      })
      .toBuffer();

    // Precondition: the fixture really does carry the metadata we intend to strip.
    expect((await sharp(source).metadata()).exif).toBeDefined();

    const result = await resizeAvatar(source);
    const stored = await sharp(result.data).metadata();

    expect(stored.exif).toBeUndefined();
  });

  it("applies EXIF orientation to the pixels before stripping it", async () => {
    // Orientation 6 means "rotate 90° clockwise to display". If we stripped the
    // tag without honouring it the photo would be stored sideways, which is the
    // classic resize bug.
    // `withMetadata({orientation})` rather than `withExif`: sharp normalises the
    // Orientation tag out of a generic `withExif({IFD0: ...})` call, so that
    // fixture silently produced orientation 1 and the test passed for the wrong
    // reason. Verified by reading the tag back before asserting.
    const source = await sharp({
      create: { width: 800, height: 400, channels: 3, background: "#404040" },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();

    expect((await sharp(source).metadata()).orientation).toBe(6);

    const result = await resizeAvatar(source);

    // 800x400 rotated becomes 400x800: the short edge becomes the long one.
    expect(result.height).toBeGreaterThan(result.width);
  });

  it("rejects a file that is not an image", async () => {
    await expect(resizeAvatar(Buffer.from("this is a text file, not a photo"))).rejects.toThrow(
      ImageRejectedError
    );
  });

  it("rejects SVG, which is a document rather than a picture", async () => {
    const svg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100"/></svg>`
    );
    await expect(resizeAvatar(svg)).rejects.toThrow(ImageRejectedError);
  });

  it("rejects an empty upload", async () => {
    await expect(resizeAvatar(Buffer.alloc(0))).rejects.toThrow(/empty/i);
  });

  it("rejects an upload above the size limit before decoding it", async () => {
    // Allocated but not a valid image: the size check must fire first, so this
    // never reaches the decoder.
    const oversized = Buffer.alloc(AVATAR_MAX_UPLOAD_BYTES + 1);
    await expect(resizeAvatar(oversized)).rejects.toThrow(/larger than/i);
  });

  it("produces a stored image well under the row size we budget for", async () => {
    const source = await photo(3000, 3000);
    const result = await resizeAvatar(source);

    // The migration's comment claims ~37 KiB per member. Keep that honest.
    expect(result.sizeBytes).toBeLessThan(80 * 1024);
  });
});
