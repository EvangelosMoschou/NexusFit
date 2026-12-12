import { constants, gunzipSync, gzipSync } from "node:zlib";
import { Repository } from "../repository";
import { FloorPlanPayload } from "../types";
import { toIsoOrNull, type TenantDb } from "./client";
import { toBytes } from "./mediaPg";

// The Postgres implementation of the gym floor plan, plus the payload codec.
//
// ## Why the interface is byte-oriented
//
// `getFloorPlanPayload` returns the payload ALREADY DECOMPRESSED, because the
// plan's format is owned by the portable `@/modules/gym-floor-plan` codec at the
// HTTP boundary. This layer never parses or validates a plan: it receives opaque
// bytes, gzips them with the format envelope, and returns the same bytes after
// inflating. That is what keeps this layer swappable and the plan portable.
//
// ## Where the bytes live
//
// A dedicated `floor_plan` table with a BYTEA column (migration
// `004_floor_plan.sql`), not a `site_config` row. `site_config.value` is JSONB and
// therefore cannot hold binary at all; base64 would inflate the row by a third and
// make the column's declared meaning a lie. The other reason is in the SQLite
// module's own comment: `site_config` is read by every visitor's `GET /api/config`
// and rewritten by every unrelated admin save, and a ~100 KB plan does not belong
// in that row. The migration carries the full rationale.
//
// ## The envelope
//
// Copied from `src/lib/db/floorPlanCompression.ts` rather than imported, because
// that module is scheduled for deletion with the SQLite layer. The ALGORITHM is
// copied exactly, because the envelope is a data contract: a blob written by
// SQLite must inflate here and vice versa.
//
// | byte | meaning                                                   |
// | ---- | --------------------------------------------------------- |
// | 0-1  | magic 0x4E 0x46 ("NF")                                    |
// | 2    | format tag: 0x01 = gzip, deflate                           |
//
// The format tag makes a future codec (brotli, zstd) additive: bump the tag, keep
// reading gzip. `decompressPlanPayload` returns `null` for anything it does not
// POSITIVELY recognise — wrong magic, unknown tag, truncation, corrupt CRC, or a
// blob that would inflate past `MAX_PAYLOAD_BYTES` — so a corrupt or hostile row
// can only ever produce "no plan", never a crash.

/** Envelope magic: "NF" for NexusFit. Never changes; it is the escape hatch. */
const MAGIC_0 = 0x4e;
const MAGIC_1 = 0x46;

/** Payload format tag: gzip. */
export const PAYLOAD_FORMAT_GZIP = 0x01;

/** The `payload_format` column value written alongside a gzip payload. */
export const PAYLOAD_FORMAT_NAME = "gzip";

/** Length of the envelope prefix in bytes (magic + format tag). */
export const PAYLOAD_ENVELOPE_LENGTH = 3;

/**
 * Largest blob we are willing to inflate, in bytes (8 MB).
 *
 * A gzip bomb needs almost no input to expand enormously. Checked BEFORE
 * inflating, against the declared size in the gzip trailer, so an obvious bomb is
 * rejected without allocating anything — and again after inflating, because the
 * declared size is attacker-controlled too. A legitimate 160x160 plan is ~90 KB,
 * so this leaves two orders of magnitude of headroom.
 */
export const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

/** gzip's own minimum length: 10-byte header + 8-byte trailer. */
const GZIP_MIN_LENGTH = 18;

/** The single row id. One plan per tenant. */
export const FLOOR_PLAN_ROW_ID = "default";

function isGzipEnvelope(bytes: Uint8Array): boolean {
  return (
    bytes.length >= PAYLOAD_ENVELOPE_LENGTH &&
    bytes[0] === MAGIC_0 &&
    bytes[1] === MAGIC_1 &&
    bytes[2] === PAYLOAD_FORMAT_GZIP
  );
}

/**
 * Wraps `bytes` in the envelope and gzips them.
 *
 * The envelope is a PREFIX OUTSIDE the gzip container so a reader can identify
 * the format without inflating anything. Default compression level (6) is the
 * measured optimum for this payload: level 9 is the same rounded size for 4x the
 * CPU, level 1 is visibly worse on disk.
 */
export function compressPlanPayload(bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("compressPlanPayload expects a Uint8Array");
  }

  const body = new Uint8Array(gzipSync(bytes, { level: constants.Z_DEFAULT_COMPRESSION }));

  const out = new Uint8Array(PAYLOAD_ENVELOPE_LENGTH + body.length);
  out[0] = MAGIC_0;
  out[1] = MAGIC_1;
  out[2] = PAYLOAD_FORMAT_GZIP;
  out.set(body, PAYLOAD_ENVELOPE_LENGTH);
  return out;
}

/**
 * Reverses {@link compressPlanPayload}: the original bytes, or `null` for
 * anything it does not positively recognise. It never throws.
 */
export function decompressPlanPayload(bytes: Uint8Array): Uint8Array | null {
  try {
    if (!(bytes instanceof Uint8Array)) return null;
    if (bytes.length < PAYLOAD_ENVELOPE_LENGTH + GZIP_MIN_LENGTH) return null;
    if (!isGzipEnvelope(bytes)) return null;

    const body = bytes.subarray(PAYLOAD_ENVELOPE_LENGTH);

    // Cheap pre-check on ISIZE (gzip trailer, little-endian, modulo 2^32). A
    // wrapped value can only make this stricter, never looser, so a real payload
    // under MAX_PAYLOAD_BYTES can never be falsely rejected.
    if (body.length >= GZIP_MIN_LENGTH) {
      const declared =
        (body[body.length - 4] |
          (body[body.length - 3] << 8) |
          (body[body.length - 2] << 16) |
          (body[body.length - 1] << 24)) >>>
        0;
      if (declared > MAX_PAYLOAD_BYTES) return null;
    }

    // `maxOutputLength` is the authoritative guard: zlib itself aborts once the
    // output would exceed it, so a declared-size lie cannot exhaust memory.
    const inflated = gunzipSync(body, { maxOutputLength: MAX_PAYLOAD_BYTES });
    if (inflated.length > MAX_PAYLOAD_BYTES) return null;

    return new Uint8Array(inflated);
  } catch {
    // Truncated stream, bad CRC, missing trailer, output cap exceeded, … all mean
    // "this row is not a payload we can read".
    return null;
  }
}

/** True when `bytes` looks like our envelope, without inflating anything. */
export function isCompressedPlanPayload(bytes: Uint8Array): boolean {
  return bytes instanceof Uint8Array && isGzipEnvelope(bytes);
}

/** What "no plan" looks like. A fresh value each time so callers cannot mutate it. */
function emptyFloorPlan(): FloorPlanPayload {
  return { payload: null, format: null, updatedAt: null };
}

interface FloorPlanRow {
  payload: unknown;
  payload_format: string | null;
  updated_at: unknown;
}

/** Builds the floor-plan methods bound to one tenant. */
export function createFloorPlanRepository(
  run: TenantDb["run"]
): Pick<Repository, "getFloorPlanPayload" | "saveFloorPlanPayload" | "deleteFloorPlan"> {
  /**
   * Reads the tenant's plan payload, decompressed.
   *
   * An absent row, an unreadable blob and a failed query all resolve to the empty
   * record instead of throwing: the HTTP layer already has a "no plan" response,
   * and a corrupt row must not become a 500. A payload of ZERO bytes is a
   * different thing from no payload and is returned as such (`payload.length ===
   * 0`), because the interface documents an empty payload as legitimate.
   */
  async function getFloorPlanPayload(): Promise<FloorPlanPayload> {
    try {
      const row = await run(async (client) => {
        const result = await client.query<FloorPlanRow>(
          `SELECT payload, payload_format, updated_at
             FROM floor_plan
            WHERE tenant_id = current_setting('app.tenant_id', true)
              AND id = $1`,
          [FLOOR_PLAN_ROW_ID]
        );
        return result.rows[0];
      });

      if (!row || row.payload === null || row.payload === undefined) {
        return emptyFloorPlan();
      }

      // Normalise the driver's binary type (Buffer on `pg`, Uint8Array on PGlite)
      // before the codec sees it. A driver that handed back a string is a corrupt
      // row, not a crash.
      let stored: Uint8Array;
      try {
        stored = toBytes(row.payload);
      } catch (err) {
        console.error("[postgres] getFloorPlanPayload failed: unreadable floor plan payload", err);
        return emptyFloorPlan();
      }

      const payload = decompressPlanPayload(stored);
      if (!payload) {
        console.error("[postgres] getFloorPlanPayload failed: unreadable floor plan payload");
        return emptyFloorPlan();
      }

      return {
        payload,
        format: row.payload_format ?? PAYLOAD_FORMAT_NAME,
        updatedAt: toIsoOrNull(row.updated_at),
      };
    } catch (err) {
      console.error("[postgres] getFloorPlanPayload failed:", err);
      return emptyFloorPlan();
    }
  }

  /**
   * Compresses and stores the tenant's plan payload, replacing any previous one.
   *
   * `payload` is opaque: whatever the codec produced. An empty `Uint8Array` is a
   * legitimate value and is stored as such — it is NOT treated as "no plan".
   */
  async function saveFloorPlanPayload(payload: Uint8Array): Promise<boolean> {
    try {
      if (!(payload instanceof Uint8Array)) {
        console.error("[postgres] saveFloorPlanPayload failed: payload is not a Uint8Array");
        return false;
      }

      await run(async (client) => {
        await client.query(
          `INSERT INTO floor_plan (tenant_id, id, payload, payload_format, updated_at)
           VALUES (current_setting('app.tenant_id', true), $1, $2, $3, $4)
           ON CONFLICT (tenant_id, id) DO UPDATE SET
             payload = excluded.payload,
             payload_format = excluded.payload_format,
             updated_at = excluded.updated_at`,
          // See `mediaPg.ts`: Buffer is what `pg` recognises as BYTEA, and it is
          // still a Uint8Array for PGlite.
          [
            FLOOR_PLAN_ROW_ID,
            Buffer.from(compressPlanPayload(payload)),
            PAYLOAD_FORMAT_NAME,
            new Date(),
          ]
        );
      });
      return true;
    } catch (err) {
      console.error("[postgres] saveFloorPlanPayload failed:", err);
      return false;
    }
  }

  /**
   * Removes the tenant's plan.
   *
   * Returns whether a row existed (`changes > 0` in SQLite), so deleting twice
   * reports `false` the second time rather than pretending to have deleted
   * something.
   */
  async function deleteFloorPlan(): Promise<boolean> {
    try {
      const removed = await run(async (client) => {
        const result = await client.query(
          `DELETE FROM floor_plan
            WHERE tenant_id = current_setting('app.tenant_id', true)
              AND id = $1`,
          [FLOOR_PLAN_ROW_ID]
        );
        return result.rowCount ?? 0;
      });
      return removed > 0;
    } catch (err) {
      console.error("[postgres] deleteFloorPlan failed:", err);
      return false;
    }
  }

  return { getFloorPlanPayload, saveFloorPlanPayload, deleteFloorPlan };
}
