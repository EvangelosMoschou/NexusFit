import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { migrationFiles } from "./testMigrations";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultGymConfig } from "@/config/gymConfig";
import {
  createContentRepository,
  clampNotificationLimit,
  type ContentRepository,
} from "./contentPg";
import { createConfigRepository } from "./configPg";
import { createFloorPlanRepository } from "./floorPlanPg";
import { createMediaRepository, toBytes } from "./mediaPg";
import {
  createTenantDb,
  type PgPool,
  type PgPoolClient,
  type PgQueryable,
  type PgResult,
} from "./client";

// The content surface against a REAL Postgres.
//
// PGlite is Postgres compiled to WASM, not a mock: `FORCE ROW LEVEL SECURITY`,
// `current_setting(..., true)`, `ON CONFLICT`, `BYTEA` and the JSONB type all
// behave exactly as on a server. That matters because the two things most likely
// to be wrong in this port are precisely the ones a mock would hide — whether RLS
// actually scopes every query, and whether binary data survives the driver.
//
// Every call runs as `nexusfit_app`, a NOSUPERUSER role, inside a transaction
// that sets `app.tenant_id`. Without the role RLS is bypassed silently, so a
// superuser harness would make the isolation tests pass while proving nothing.

const MIGRATIONS_DIR = "src/lib/db/postgres/migrations";

function migration(name: string): string {
  return readFileSync(path.join(process.cwd(), MIGRATIONS_DIR, name), "utf8");
}

/**
 * The migrations this suite applies: the committed three, then this lane's two.
 *
 * Deliberately NOT "every file on disk": sibling lanes are adding migrations
 * concurrently, and a half-written sibling file would fail this suite for a
 * reason that has nothing to do with this lane. A renumber must update this list
 * (it is the lane's own schema contract).
 */
// Read from disk so a newly added migration is picked up automatically.
const MIGRATIONS = migrationFiles();

async function migrated(): Promise<PGlite> {
  const db = new PGlite();
  for (const name of MIGRATIONS) await db.exec(migration(name));
  return db;
}

/**
 * A `PgPool` over PGlite.
 *
 * This adapter is the ONLY test-specific code: PGlite has no `connect()`, so the
 * production `pg.Pool` shape is emulated by handing out a client that wraps the
 * single connection. Results are normalised to `PgResult` because PGlite reports
 * `rowCount` as optional and also carries a cumulative `affectedRows`, while the
 * repository reads one portable counter.
 */
function poolOver(db: PGlite, releases: { count: number }): PgPool {
  return {
    async connect(): Promise<PgPoolClient> {
      return {
        async query<R = Record<string, unknown>>(
          text: string,
          params?: readonly unknown[]
        ): Promise<PgResult<R>> {
          const result = await db.query(text, params ? [...params] : undefined);
          return {
            rows: result.rows as R[],
            rowCount:
              typeof result.rowCount === "number"
                ? result.rowCount
                : typeof result.affectedRows === "number"
                  ? result.affectedRows
                  : null,
          };
        },
        release() {
          releases.count += 1;
        },
      };
    },
  };
}

const TENANTS = ["gym-a", "gym-b", "gym-c", "gym-d", "gym-e", "gym-f", "gym-g", "gym-h"];
const MEMBER_A = "m-a";
const MEMBER_A2 = "m-a2";
const MEMBER_B = "m-b";

async function seed(db: PGlite): Promise<void> {
  const tenantValues = TENANTS.map((id) => `('${id}', '${id}', 'x')`).join(",");
  await db.exec(`
    INSERT INTO tenants (id, name, admin_password_hash) VALUES ${tenantValues};
    INSERT INTO members (id, tenant_id, member_code, full_name, email, pin_code, expires_at)
      VALUES
      ('${MEMBER_A}',  'gym-a', 'NX-1', 'Alice',  'alice@a.test',  'h', '2030-01-01'),
      ('${MEMBER_A2}', 'gym-a', 'NX-2', 'Alicia', 'alicia@a.test', 'h', '2030-01-01'),
      ('${MEMBER_B}',  'gym-b', 'NX-1', 'Bob',    'bob@b.test',    'h', '2030-01-01');
  `);
}

describe("content surface (Postgres)", () => {
  const releases = { count: 0 };
  let db: PGlite;
  let pool: PgPool;

  function repositoryFor(tenantId: string): ContentRepository {
    return createContentRepository(pool, tenantId);
  }

  beforeAll(async () => {
    db = await migrated();
    await seed(db);
    pool = poolOver(db, releases);
  });

  afterAll(async () => {
    await db.close();
  });

  // ---------------------------------------------------------------------------
  // Gym configuration
  // ---------------------------------------------------------------------------

  describe("gym config", () => {
    it("returns the defaults for a tenant that never saved a config", async () => {
      const repository = repositoryFor("gym-a");
      await expect(repository.getGymConfig()).resolves.toEqual(defaultGymConfig);
    });

    it("persists an update and reads it back", async () => {
      // PORTED from sqliteDb.test.ts: "returns the seeded gym config and persists
      // updates". The default gym name is the seeded value.
      const repository = repositoryFor("gym-a");
      const initial = await repository.getGymConfig();
      expect(initial.gymName).toBe("NEXUS ATHLETICS");

      await expect(repository.updateGymConfig({ gymName: "NEXUS TEST GYM" })).resolves.toBe(true);
      await expect(repository.getGymConfig()).resolves.toMatchObject({ gymName: "NEXUS TEST GYM" });
    });

    it("maps a mandatory legal disclosure through the database", async () => {
      // PORTED from sqliteDb.test.ts: "merges mandatory legal disclosures into an
      // older saved config", driven through the real JSONB row. This is the case a
      // pure-function test cannot cover: the write path could store a shape the
      // read path cannot repair.
      const repository = repositoryFor("gym-c");
      await repository.updateGymConfig({
        legal: {
          tos: [{ title: "1. Γενικοί Όροι", body: "custom tos" }],
          privacy: [
            { title: "1. Υπεύθυνος Επεξεργασίας", body: "custom owner" },
            { title: "5. Διατήρηση Δεδομένων", body: "OLD RETENTION" },
            { title: "10. Custom", body: "keep me" },
          ],
        },
      });

      const config = await repository.getGymConfig();
      const privacy = config.legal.privacy;
      expect(privacy.find((s) => s.title === "5. Διατήρηση Δεδομένων")?.body).toContain(
        "self-service"
      );
      expect(privacy.some((s) => s.title === "8. Λογαριασμοί Προσωπικού")).toBe(true);
      expect(privacy.some((s) => s.title === "10. Custom")).toBe(true);
      expect(privacy.some((s) => s.title === "10. Αρχείο Ενεργειών")).toBe(true);
      expect(privacy.find((s) => s.title === "1. Υπεύθυνος Επεξεργασίας")?.body).toBe(
        "custom owner"
      );
      expect(config.legal.tos.find((s) => s.title === "1. Γενικοί Όροι")?.body).toBe("custom tos");
    });

    it("migrates the old template address and hides stale coordinates", async () => {
      // PORTED from sqliteDb.test.ts: "migrates the old template address and hides
      // stale coordinates for custom addresses". The two-step sequence is the
      // point: the first save looks like the old template, the second is custom
      // and unsaved coordinates must NOT be inherited from the first read.
      const repository = repositoryFor("gym-d");

      await repository.updateGymConfig({
        address: "Λεωφόρος Βουλιαγμένης 128, Γλυφάδα",
        city: "Αθήνα",
        phone: undefined,
        latitude: undefined,
        longitude: undefined,
      });

      const migratedConfig = await repository.getGymConfig();
      expect(migratedConfig.address).toBe(defaultGymConfig.address);
      expect(migratedConfig.city).toBe(defaultGymConfig.city);
      expect(migratedConfig.latitude).toBe(defaultGymConfig.latitude);
      expect(migratedConfig.longitude).toBe(defaultGymConfig.longitude);

      await repository.updateGymConfig({
        address: "Οδός Παραδείγματος 10",
        city: "Πάτρα",
        latitude: undefined,
        longitude: undefined,
      });

      const custom = await repository.getGymConfig();
      expect(custom.address).toBe("Οδός Παραδείγματος 10");
      expect(custom.latitude).toBeUndefined();
      expect(custom.longitude).toBeUndefined();
    });

    it("applies a patch over the current merged config, not over the raw row", async () => {
      // An admin changing one field must not resurrect a stale legal body: the
      // patch is merged on top of the REPAIRED config.
      const repository = repositoryFor("gym-e");
      await repository.updateGymConfig({
        gymName: "FIRST",
        legal: { tos: [], privacy: [{ title: "5. Διατήρηση Δεδομένων", body: "STALE" }] },
      });
      await repository.updateGymConfig({ capacity: 99 });

      const config = await repository.getGymConfig();
      expect(config.gymName).toBe("FIRST");
      expect(config.capacity).toBe(99);
      expect(config.legal.privacy.find((s) => s.title === "5. Διατήρηση Δεδομένων")?.body).not.toBe(
        "STALE"
      );
    });

    it("keeps configs isolated between tenants", async () => {
      // RLS on site_config, proven through the repository rather than a raw query.
      const a = repositoryFor("gym-a");
      const b = repositoryFor("gym-b");
      await a.updateGymConfig({ gymName: "ONLY A" });
      await b.updateGymConfig({ gymName: "ONLY B" });

      await expect(a.getGymConfig()).resolves.toMatchObject({ gymName: "ONLY A" });
      await expect(b.getGymConfig()).resolves.toMatchObject({ gymName: "ONLY B" });
    });
  });

  // ---------------------------------------------------------------------------
  // Floor plan
  // ---------------------------------------------------------------------------

  describe("floor plan", () => {
    /** Bytes that are not valid UTF-8, including a stray continuation byte. */
    const PLAN_BYTES = new Uint8Array([
      0x7b, 0x22, 0x66, 0x6c, 0x6f, 0x6f, 0x72, 0x73, 0x22, 0x3a, 0x5b, 0x00, 0xff, 0xc3, 0x28,
      0x80, 0xfe, 0x01,
    ]);

    it("reports no plan before one is saved", async () => {
      const repository = repositoryFor("gym-a");
      await expect(repository.getFloorPlanPayload()).resolves.toEqual({
        payload: null,
        format: null,
        updatedAt: null,
      });
    });

    it("round-trips binary bytes through gzip and BYTEA", async () => {
      // The important properties: the bytes come back IDENTICAL (they are not
      // valid UTF-8, so any text round trip corrupts them), the payload is
      // already decompressed, and the metadata is filled in.
      const repository = repositoryFor("gym-a");
      await expect(repository.saveFloorPlanPayload(PLAN_BYTES)).resolves.toBe(true);

      const stored = await repository.getFloorPlanPayload();
      expect(stored.payload).toBeInstanceOf(Uint8Array);
      expect(Array.from(stored.payload ?? [])).toEqual(Array.from(PLAN_BYTES));
      expect(stored.format).toBe("gzip");
      expect(stored.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });

    it("stores the payload compressed rather than as-is", async () => {
      // A realistic plan is extremely repetitive; the envelope + gzip is what
      // keeps the row small. Asserted on the raw column, which is the only place
      // compression is observable through this interface.
      const repository = repositoryFor("gym-b");
      const repetitive = new TextEncoder().encode(
        JSON.stringify(Array.from({ length: 2000 }, (_, i) => ["e", i % 12]))
      );
      await repository.saveFloorPlanPayload(repetitive);

      const restored = await repository.getFloorPlanPayload();
      expect(Array.from(restored.payload ?? [])).toEqual(Array.from(repetitive));

      const raw = await db.query<{ bytes: number }>(
        `SELECT octet_length(payload)::int AS bytes
           FROM floor_plan
          WHERE tenant_id = 'gym-b' AND id = 'default'`
      );
      // The query runs outside RLS scope above, so read it as the owner is fine:
      // this is the migration owner, and there is one plan row.
      expect(raw.rows[0].bytes).toBeLessThan(repetitive.length);
    });

    it("treats an empty payload as a plan, not as no plan", async () => {
      // The interface documents this explicitly: `payload: null` means no plan,
      // an empty Uint8Array is a legitimate (if degenerate) plan.
      const repository = repositoryFor("gym-c");
      await expect(repository.saveFloorPlanPayload(new Uint8Array(0))).resolves.toBe(true);
      const stored = await repository.getFloorPlanPayload();
      expect(stored.payload).not.toBeNull();
      expect(stored.payload).toHaveLength(0);
    });

    it("replaces the previous plan on save and deletes it", async () => {
      const repository = repositoryFor("gym-d");
      await repository.saveFloorPlanPayload(new Uint8Array([1, 2, 3]));
      await repository.saveFloorPlanPayload(new Uint8Array([4, 5]));

      expect(Array.from((await repository.getFloorPlanPayload()).payload ?? [])).toEqual([4, 5]);
      await expect(repository.deleteFloorPlan()).resolves.toBe(true);
      // Deleting again reports that nothing was deleted, like SQLite's changes>0.
      await expect(repository.deleteFloorPlan()).resolves.toBe(false);
      await expect(repository.getFloorPlanPayload()).resolves.toEqual({
        payload: null,
        format: null,
        updatedAt: null,
      });
    });

    it("rejects a payload that is not a Uint8Array without writing", async () => {
      const repository = repositoryFor("gym-e");
      await expect(repository.saveFloorPlanPayload("not bytes" as never)).resolves.toBe(false);
      await expect(repository.getFloorPlanPayload()).resolves.toMatchObject({ payload: null });
    });

    it("resolves a corrupt stored payload to no plan instead of throwing", async () => {
      // A row that is not our envelope (wrong magic) or is truncated gzip must
      // read as "no plan": the HTTP layer already has that response, and a
      // corrupt row must not become a 500.
      const repository = repositoryFor("gym-f");
      await repository.saveFloorPlanPayload(new Uint8Array([1, 2, 3]));

      // Overwrite the column with hostile bytes as the migration owner, scoped
      // to this tenant so the other tenants' plans are unaffected.
      await db.query(
        `UPDATE floor_plan SET payload = $1 WHERE tenant_id = 'gym-f' AND id = 'default'`,
        [new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09])]
      );
      const empty = await repository.getFloorPlanPayload();
      expect(empty).toEqual({ payload: null, format: null, updatedAt: null });

      // Truncated gzip: a valid envelope with a mutilated body.
      const valid = await (async () => {
        const repo = repositoryFor("gym-g");
        await repo.saveFloorPlanPayload(new Uint8Array([9, 9, 9]));
        const row = await db.query<{ payload: Uint8Array }>(
          `SELECT payload FROM floor_plan WHERE tenant_id = 'gym-g' AND id = 'default'`
        );
        return row.rows[0].payload;
      })();
      const truncated = valid.slice(0, valid.length - 4);
      await db.query(
        `UPDATE floor_plan SET payload = $1 WHERE tenant_id = 'gym-g' AND id = 'default'`,
        [truncated]
      );
      expect((await repositoryFor("gym-g").getFloorPlanPayload()).payload).toBeNull();
      expect(empty.payload).toBeNull();
    });

    it("keeps floor plans isolated between tenants", async () => {
      const a = repositoryFor("gym-a");
      const b = repositoryFor("gym-h");
      await a.saveFloorPlanPayload(new Uint8Array([1]));
      await b.saveFloorPlanPayload(new Uint8Array([2]));

      expect(Array.from((await a.getFloorPlanPayload()).payload ?? [])).toEqual([1]);
      expect(Array.from((await b.getFloorPlanPayload()).payload ?? [])).toEqual([2]);
    });
  });

  // ---------------------------------------------------------------------------
  // Media
  // ---------------------------------------------------------------------------

  describe("media", () => {
    it("round-trips real binary bytes that are not valid UTF-8", async () => {
      // PORTED from sqliteDb.test.ts: "stores, serves and deletes gallery media",
      // strengthened with bytes that are NOT valid UTF-8 (a stray 0x80
      // continuation byte and a truncated 0xC3 sequence) so a decode-to-text bug
      // fails loudly instead of silently corrupting the image.
      const repository = repositoryFor("gym-a");
      const bytes = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0xc3, 0x28, 0x80, 0x01,
      ]);

      const saved = await repository.saveMedia({
        filename: "test.png",
        mime: "image/png",
        size: bytes.length,
        alt: "Δοκιμαστική φωτογραφία",
        data: bytes,
      });
      expect(saved).not.toBeNull();

      const listed = await repository.listMedia();
      const item = listed.find((entry) => entry.id === saved?.id);
      expect(item).toMatchObject({
        filename: "test.png",
        mime: "image/png",
        size: bytes.length,
        alt: "Δοκιμαστική φωτογραφία",
      });

      const fetched = await repository.getMedia(saved!.id);
      expect(fetched?.mime).toBe("image/png");
      // Byte-for-byte, not "the string survived".
      expect(Array.from(fetched!.data)).toEqual(Array.from(bytes));

      // Ported: delete removes it, and reading it afterwards is null.
      await expect(repository.deleteMedia(saved!.id)).resolves.toBe(true);
      await expect(repository.getMedia(saved!.id)).resolves.toBeNull();
    });

    it("returns a plain Uint8Array, not the driver's Buffer", async () => {
      // PGlite hands back a Uint8Array and `pg` a Buffer; MediaWithData promises a
      // Uint8Array. `toBytes` is exercised directly with a Buffer because that is
      // the driver shape this suite cannot produce.
      const buffer = Buffer.from([0x00, 0x80, 0xff, 0x41]);
      const normalised = toBytes(buffer);
      expect(normalised).toBeInstanceOf(Uint8Array);
      expect(Buffer.isBuffer(normalised)).toBe(false);
      expect(Array.from(normalised)).toEqual([0x00, 0x80, 0xff, 0x41]);
      // A copy, not a view: mutating the source must not change the result.
      buffer[0] = 0x99;
      expect(normalised[0]).toBe(0x00);
    });

    it("lists newest first and reports an unknown id as null", async () => {
      const repository = repositoryFor("gym-b");
      const first = await repository.saveMedia({
        filename: "first.png",
        mime: "image/png",
        size: 1,
        alt: "",
        data: new Uint8Array([1]),
      });
      const second = await repository.saveMedia({
        filename: "second.png",
        mime: "image/png",
        size: 1,
        alt: "",
        data: new Uint8Array([2]),
      });

      const ids = (await repository.listMedia()).map((item) => item.id);
      expect(ids.indexOf(second!.id)).toBeLessThan(ids.indexOf(first!.id));
      await expect(repository.getMedia("media-does-not-exist")).resolves.toBeNull();
      await expect(repository.deleteMedia("media-does-not-exist")).resolves.toBe(false);
    });

    it("refuses an upload once the library holds the maximum", async () => {
      // SQLite returned null at 60 items; the cap must survive the port. The 60
      // rows are inserted in one statement (as the app role, inside its
      // transaction) so this test measures the cap, not 60 round trips.
      const repository = repositoryFor("gym-d");
      await db.exec("BEGIN");
      await db.exec("SET LOCAL ROLE nexusfit_app");
      await db.query("SELECT set_config('app.tenant_id', $1, true)", ["gym-d"]);
      await db.query(
        `INSERT INTO media (id, tenant_id, filename, mime_type, size, alt, data, created_at)
         SELECT 'bulk-' || g, 'gym-d', 'f' || g || '.png', 'image/png', 1, '', '\\x00'::bytea, now()
           FROM generate_series(1, 60) AS g`
      );
      await db.query("COMMIT");

      await expect(
        repository.saveMedia({
          filename: "overflow.png",
          mime: "image/png",
          size: 1,
          alt: "",
          data: new Uint8Array([1]),
        })
      ).resolves.toBeNull();

      // One slot freed is one slot usable again.
      await repository.deleteMedia("bulk-1");
      await expect(
        repository.saveMedia({
          filename: "fits.png",
          mime: "image/png",
          size: 1,
          alt: "",
          data: new Uint8Array([2]),
        })
      ).resolves.not.toBeNull();
    });

    it("keeps media isolated between tenants", async () => {
      // The strongest form: even a caller holding the exact id cannot read
      // another tenant's bytes.
      const a = repositoryFor("gym-a");
      const b = repositoryFor("gym-b");
      const saved = await a.saveMedia({
        filename: "private.png",
        mime: "image/png",
        size: 3,
        alt: "private",
        data: new Uint8Array([7, 7, 7]),
      });

      await expect(b.getMedia(saved!.id)).resolves.toBeNull();
      await expect(b.deleteMedia(saved!.id)).resolves.toBe(false);
      expect((await b.listMedia()).some((item) => item.id === saved!.id)).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // Notifications
  // ---------------------------------------------------------------------------

  describe("member notifications", () => {
    it("creates deduplicated notifications and tracks read state", async () => {
      // PORTED from sqliteDb.test.ts: "creates deduplicated member notifications
      // and tracks read state". `ensureMemberNotification` returns whether the row
      // was CREATED; the unique (member_id, dedupe_key) constraint is what makes
      // generation idempotent, so the duplicate path is the load-bearing one.
      const repository = repositoryFor("gym-a");
      const input = {
        type: "announcement",
        title: "Test notice",
        body: "Test body",
        dedupeKey: "test-notification:1",
      };

      await expect(repository.ensureMemberNotification(MEMBER_A2, input)).resolves.toBe(true);
      await expect(repository.ensureMemberNotification(MEMBER_A2, input)).resolves.toBe(false);
      await expect(repository.getUnreadNotificationCount(MEMBER_A2)).resolves.toBe(1);

      const notifications = await repository.listMemberNotifications(MEMBER_A2);
      expect(notifications).toHaveLength(1);
      expect(notifications[0].title).toBe("Test notice");
      expect(notifications[0].read_at).toBeNull();
      expect(notifications[0].dedupe_key).toBe("test-notification:1");
      expect(notifications[0].created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      await expect(
        repository.markMemberNotificationRead(MEMBER_A2, notifications[0].id)
      ).resolves.toBe(true);
      await expect(repository.getUnreadNotificationCount(MEMBER_A2)).resolves.toBe(0);
      // Already read → nothing changed.
      await expect(
        repository.markMemberNotificationRead(MEMBER_A2, notifications[0].id)
      ).resolves.toBe(false);

      await expect(
        repository.ensureMemberNotification(MEMBER_A2, {
          type: "schedule",
          title: "Schedule",
          body: "Changed",
          dedupeKey: "test-notification:2",
        })
      ).resolves.toBe(true);
      await expect(repository.markAllMemberNotificationsRead(MEMBER_A2)).resolves.toBe(1);
      await expect(repository.getUnreadNotificationCount(MEMBER_A2)).resolves.toBe(0);
      // Nothing unread left → zero changed, not an error.
      await expect(repository.markAllMemberNotificationsRead(MEMBER_A2)).resolves.toBe(0);
    });

    it("scopes a notification to its member", async () => {
      // A dedupe key is unique PER MEMBER: the same key for another member is a
      // new notification, not a duplicate.
      const repository = repositoryFor("gym-a");
      const shared = {
        type: "announcement",
        title: "Shared",
        body: "Body",
        dedupeKey: "shared-key:1",
      };
      await expect(repository.ensureMemberNotification(MEMBER_A, shared)).resolves.toBe(true);
      await expect(repository.ensureMemberNotification(MEMBER_A2, shared)).resolves.toBe(true);

      // And one member cannot mark another member's notification read.
      const [notification] = await repository.listMemberNotifications(MEMBER_A2, 1);
      await expect(repository.markMemberNotificationRead(MEMBER_A, notification.id)).resolves.toBe(
        false
      );
    });

    it("orders the feed newest first and honours the limit clamp", async () => {
      const repository = repositoryFor("gym-e");
      for (const key of ["order:1", "order:2", "order:3"]) {
        await repository.ensureMemberNotification(MEMBER_A, {
          type: "announcement",
          title: key,
          body: "body",
          dedupeKey: key,
        });
        // created_at has millisecond resolution, and three inserts can share a
        // millisecond. The contract under test is "newest first", so the test
        // makes the timestamps genuinely distinct rather than asserting an order
        // SQLite never specified for ties either.
        await new Promise((resolve) => setTimeout(resolve, 2));
      }

      const all = await repository.listMemberNotifications(MEMBER_A);
      expect(all.map((n) => n.title)).toEqual(["order:3", "order:2", "order:1"]);
      await expect(repository.listMemberNotifications(MEMBER_A, 2)).resolves.toHaveLength(2);
      // The clamp is SQLite's, including the non-finite fallback and the 1 floor.
      expect(clampNotificationLimit(0)).toBe(1);
      expect(clampNotificationLimit(-5)).toBe(1);
      expect(clampNotificationLimit(1000)).toBe(100);
      expect(clampNotificationLimit(Number.NaN)).toBe(50);
      await expect(repository.listMemberNotifications(MEMBER_A, 0)).resolves.toHaveLength(1);
    });

    it("keeps notification feeds isolated between tenants", async () => {
      const a = repositoryFor("gym-a");
      const b = repositoryFor("gym-b");
      const key = `tenant-isolation:${Date.now()}`;
      await a.ensureMemberNotification(MEMBER_A, {
        type: "announcement",
        title: "Only A",
        body: "body",
        dedupeKey: key,
      });

      // Same dedupe key, different tenant, different member: must be its own row.
      await expect(
        b.ensureMemberNotification(MEMBER_B, {
          type: "announcement",
          title: "Only B",
          body: "body",
          dedupeKey: key,
        })
      ).resolves.toBe(true);
      expect((await b.listMemberNotifications(MEMBER_B)).some((n) => n.title === "Only A")).toBe(
        false
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Composition and lifecycle
  // ---------------------------------------------------------------------------

  describe("repository composition", () => {
    it("exposes the whole content surface as one object", async () => {
      const repository = repositoryFor("gym-f");
      const methods = [
        "getGymConfig",
        "updateGymConfig",
        "getFloorPlanPayload",
        "saveFloorPlanPayload",
        "deleteFloorPlan",
        "listMedia",
        "getMedia",
        "saveMedia",
        "deleteMedia",
        "ensureMemberNotification",
        "listMemberNotifications",
        "getUnreadNotificationCount",
        "markMemberNotificationRead",
        "markAllMemberNotificationsRead",
      ] as const;
      for (const method of methods) expect(typeof repository[method]).toBe("function");
    });

    it("releases its connection after every method, including when it throws", async () => {
      // A leaked pool slot is a production outage that no functional assertion
      // would catch. The release lives in `finally`, and this proves the
      // composition goes through it: exactly one release per call, and a call
      // whose callback THROWS still releases.
      const before = releases.count;
      const repository = repositoryFor("gym-a");
      await repository.getGymConfig();
      await repository.getFloorPlanPayload();
      await repository.listMedia();
      await repository.getUnreadNotificationCount(MEMBER_A);
      expect(releases.count - before).toBe(4);

      // The same bound runner the factories receive, with a throwing callback.
      await expect(
        createTenantDb(pool, "gym-a").run(async () => {
          throw new Error("boom");
        })
      ).rejects.toThrow("boom");
      expect(releases.count - before).toBe(5);
    });

    it("does not leak one tenant's rows into the next call", async () => {
      // SET LOCAL is transaction-scoped; a pooled connection that kept it would
      // make the next tenant read the previous tenant's data. Alternating here
      // is the cheap version of that check.
      for (let i = 0; i < 10; i += 1) {
        const tenant = i % 2 === 0 ? "gym-a" : "gym-b";
        const config = await repositoryFor(tenant).getGymConfig();
        expect(config.gymName).toBe(tenant === "gym-a" ? "ONLY A" : "ONLY B");
      }
    });

    it("fails closed: an unscoped session sees no config row", async () => {
      // If a method ever forgot to scope its transaction, the policy would return
      // nothing. Asserted on the raw table so the failure is unmistakable.
      await db.exec("BEGIN");
      await db.exec("SET LOCAL ROLE nexusfit_app");
      const rows = await db.query("SELECT key FROM site_config");
      await db.exec("ROLLBACK");
      expect(rows.rows).toHaveLength(0);
    });
  });
});

// The factory helpers are exercised through the composition above; these type
// checks keep them from being dropped as unused exports in a refactor.
describe("content repository factories", () => {
  it("build from a tenant runner", () => {
    // The factories are pure wiring: they must return the documented number of
    // methods and never touch the database while doing so.
    let queried = 0;
    const run = async <T>(fn: (tx: PgQueryable) => Promise<T>): Promise<T> => {
      queried += 1;
      return fn({
        query: async () => {
          throw new Error("the factories must not query");
        },
      });
    };

    expect(Object.keys(createConfigRepository(run)).sort()).toEqual([
      "getGymConfig",
      "updateGymConfig",
    ]);
    expect(Object.keys(createFloorPlanRepository(run))).toHaveLength(3);
    expect(Object.keys(createMediaRepository(run))).toHaveLength(4);
    expect(queried).toBe(0);
  });
});
