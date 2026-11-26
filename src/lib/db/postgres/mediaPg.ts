import { randomUUID } from "node:crypto";
import { Repository } from "../repository";
import { DbMedia, MediaInput, MediaWithData } from "../types";
import { toIso, type TenantDb } from "./client";

// Gallery media (admin uploads), with the bytes in Postgres.
//
// ## Binary round trip
//
// `media.data` is BYTEA, so this is binary end to end. What the driver hands back
// differs by driver — `pg` returns a `Buffer`, PGlite returns a plain
// `Uint8Array` — and `MediaWithData.data` promises a `Uint8Array`. `toBytes`
// normalises both, and also accepts an `ArrayBuffer` (a driver in binary mode may
// produce one) and a `\x…` hex string. The tests drive bytes that are NOT valid
// UTF-8, because that is the case where a decode-to-text bug corrupts silently
// instead of failing.
//
// ## Two columns the committed schema lacked
//
// `001_initial.sql` has (filename, mime_type, data, published, created_at), but
// the interface exposes `alt` and `size` as well. Migration
// `006_media_alt_size.sql` adds both: `alt` is authored accessibility text that
// cannot be derived, and `size` is the byte length the admin UI prints. `published`
// is not surfaced by the interface (SQLite had no such concept), so every row is
// created published and the read path does not filter on it — filtering would be
// new behaviour, not a port.

/** Cap on stored items, matching `src/lib/db/media.ts`. */
const MAX_MEDIA_ITEMS = 60;

/**
 * BYTEA as the `Uint8Array` the interface promises.
 *
 * Measured on both drivers: `pg` returns a `Buffer` (a `Uint8Array` subclass)
 * while PGlite returns a plain `Uint8Array`. Both satisfy `instanceof
 * Uint8Array`, but a `Buffer` is a view onto a shared pool, so returning one as-is
 * would let a later write mutate bytes a previous read handed out. A copy makes
 * the value independent of the driver's buffer.
 */
export function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === "string") {
    // A driver that hands BYTEA back as `\x89504e47…`: decode rather than
    // silently storing the ASCII of the hex string.
    const hex = value.startsWith("\\x") ? value.slice(2) : value;
    if (hex.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(hex)) {
      return Uint8Array.from(hex.match(/.{2}/g) ?? [], (pair) => parseInt(pair, 16));
    }
  }
  throw new TypeError(`expected binary data, received ${typeof value}`);
}

interface MediaRow {
  id: string;
  filename: string;
  mime: string;
  size: unknown;
  alt: string | null;
  created_at: unknown;
}

/** Maps a row to the interface's `DbMedia`, normalising driver types. */
function toDbMedia(row: MediaRow): DbMedia {
  return {
    id: row.id,
    filename: row.filename,
    mime: row.mime,
    // INTEGER arrives as a number on both drivers, but a driver configured for
    // int8-as-string would hand back "1234"; Number() covers both, and a
    // non-numeric value floors to 0 so the UI never prints "NaN".
    size: Number.isFinite(Number(row.size)) ? Number(row.size) : 0,
    alt: row.alt ?? "",
    created_at: toIso(row.created_at),
  };
}

/** Builds the media-library methods bound to one tenant. */
export function createMediaRepository(
  run: TenantDb["run"]
): Pick<Repository, "listMedia" | "getMedia" | "saveMedia" | "deleteMedia"> {
  /** Every item, newest first, WITHOUT the bytes: the list view never needs them. */
  async function listMedia(): Promise<DbMedia[]> {
    try {
      const rows = await run(async (client) => {
        const result = await client.query<MediaRow>(
          `SELECT id, filename, mime_type AS mime, size, alt, created_at
             FROM media
            WHERE tenant_id = current_setting('app.tenant_id', true)
            ORDER BY created_at DESC`
        );
        return result.rows;
      });
      return rows.map(toDbMedia);
    } catch (err) {
      console.error("[postgres] listMedia failed:", err);
      return [];
    }
  }

  /** One item including its bytes, or `null` when it does not exist for this tenant. */
  async function getMedia(id: string): Promise<MediaWithData | null> {
    try {
      const row = await run(async (client) => {
        const result = await client.query<MediaRow & { data: unknown }>(
          `SELECT id, filename, mime_type AS mime, size, alt, created_at, data
             FROM media
            WHERE tenant_id = current_setting('app.tenant_id', true)
              AND id = $1`,
          [id]
        );
        return result.rows[0];
      });
      if (!row) return null;

      return { ...toDbMedia(row), data: toBytes(row.data) };
    } catch (err) {
      console.error("[postgres] getMedia failed:", err);
      return null;
    }
  }

  /**
   * Stores one upload. Returns the created row, or `null` when the library is
   * full — the same "at capacity is not an error" contract as SQLite.
   *
   * The count and the insert share one transaction, so two concurrent uploads
   * cannot both observe 59 items and together exceed the cap. SQLite's
   * serialisation made that free; in Postgres the transaction is the unit.
   */
  async function saveMedia(input: MediaInput): Promise<DbMedia | null> {
    try {
      const id = `media-${randomUUID()}`;
      const createdAt = new Date();
      const created = await run(async (client) => {
        const countResult = await client.query<{ c: unknown }>(
          `SELECT COUNT(*) AS c
             FROM media
            WHERE tenant_id = current_setting('app.tenant_id', true)`
        );
        // COUNT(*) is int8: PGlite parses it to a number, `pg` to a string.
        const count = Number(countResult.rows[0]?.c ?? 0);
        if (!Number.isFinite(count) || count >= MAX_MEDIA_ITEMS) return false;

        // `tenant_id` is taken from the transaction variable rather than passed
        // in, so the row can only ever belong to the tenant the transaction was
        // scoped to — the WITH CHECK policy enforces the same thing from the
        // other side.
        await client.query(
          `INSERT INTO media (tenant_id, id, filename, mime_type, size, alt, data, created_at)
           VALUES (current_setting('app.tenant_id', true), $1, $2, $3, $4, $5, $6, $7)`,
          // `Buffer.from` is not cosmetic: `pg`'s prepareValue recognises a
          // Buffer as binary, and a bare `Uint8Array` can fall through to the
          // object branch and be sent as JSON. Buffer IS a Uint8Array, so PGlite
          // accepts the same value unchanged.
          [
            id,
            input.filename,
            input.mime,
            input.size,
            input.alt,
            Buffer.from(input.data),
            createdAt,
          ]
        );
        return true;
      });

      if (!created) return null;
      return {
        id,
        filename: input.filename,
        mime: input.mime,
        size: input.size,
        alt: input.alt,
        created_at: createdAt.toISOString(),
      };
    } catch (err) {
      console.error("[postgres] saveMedia failed:", err);
      return null;
    }
  }

  /** Removes one item. Returns whether a row was deleted. */
  async function deleteMedia(id: string): Promise<boolean> {
    try {
      const removed = await run(async (client) => {
        const result = await client.query(
          `DELETE FROM media
            WHERE tenant_id = current_setting('app.tenant_id', true)
              AND id = $1`,
          [id]
        );
        return result.rowCount ?? 0;
      });
      return removed > 0;
    } catch (err) {
      console.error("[postgres] deleteMedia failed:", err);
      return false;
    }
  }

  return { listMedia, getMedia, saveMedia, deleteMedia };
}
