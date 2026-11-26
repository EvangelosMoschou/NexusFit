import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Loads and applies every migration, in order.
 *
 * The alternative — a hardcoded array in each test — silently rots the moment
 * someone adds a migration: two lanes added 004, 005 and 006 while this was
 * being written, and every test that listed "001, 002, 003" kept passing while
 * exercising a schema that no longer exists in production. Reading the directory
 * makes a forgotten migration impossible rather than merely unlikely.
 *
 * Files are sorted lexicographically, so the numeric prefix must be zero-padded
 * to three digits ("007_..."), which the existing set already is.
 */
export function migrationFiles(dir = migrationDir()): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b, "en"));
}

export function migrationDir(): string {
  return path.join(process.cwd(), "src/lib/db/postgres/migrations");
}

export function readMigration(name: string, dir = migrationDir()): string {
  return readFileSync(path.join(dir, name), "utf8");
}

/** Minimal shape of a driver that can run one statement. */
export interface Migratable {
  exec(sql: string): Promise<unknown>;
}

/**
 * Applies every migration to the given database.
 *
 * Re-running is safe: each file is written to be idempotent (`IF NOT EXISTS`,
 * `DROP POLICY IF EXISTS`), which is what lets a runner retry the last version
 * after a crash.
 */
export async function applyMigrations(db: Migratable): Promise<string[]> {
  const files = migrationFiles();
  for (const name of files) {
    await db.exec(readMigration(name));
  }
  return files;
}
