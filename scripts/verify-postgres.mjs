#!/usr/bin/env node
// Proves the Postgres wiring over a REAL connection, which the test suite cannot.
//
// The 881 unit tests run against PGlite — a genuine Postgres, but in-process, so
// they never open a socket. That covers SQL semantics and RLS policies, and it
// covers nothing about the things that actually break a deployment: the driver's
// wire encoding, role authentication, DDL permission, and whether the migration
// runner works against a server that is not inside the same process.
//
// This script closes that gap. It is meant to be run in CI against a service
// container, and locally against `docker compose up postgres`.
//
//   DATABASE_URL=postgres://owner:pw@localhost:5432/nexusfit \
//   POSTGRES_APP_PASSWORD=secret \
//     node scripts/verify-postgres.mjs
//
// It asserts, in order:
//   1. the privileged role can connect and migrate
//   2. the application role exists, is NOSUPERUSER, and can authenticate
//   3. the app role cannot run DDL
//   4. RLS isolates two tenants from each other, over the wire
//   5. RLS fails CLOSED when no tenant is set
//   6. a write through the app role is visible to that tenant and no other
//
// Every check prints a line. Any failure exits non-zero, because a CI job that
// prints warnings and passes is worse than no job.

const APP_ROLE = "nexusfit_app";
const TENANTS = ["verify-gym-a", "verify-gym-b"];

let failures = 0;

function check(name, condition, detail = "") {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function dsn() {
  const url = process.env.DATABASE_URL;
  if (!url || !url.trim()) {
    console.error(
      "DATABASE_URL is not set. This script needs the PRIVILEGED (owner) DSN: it\n" +
        "applies migrations and provisions the application role."
    );
    process.exit(2);
  }
  return url.trim();
}

/** Swaps the user/password on a DSN, preserving host, port, database and params. */
function withCredentials(url, user, password) {
  const parsed = new URL(url);
  parsed.username = user;
  parsed.password = password;
  return parsed.toString();
}

async function main() {
  const ownerDsn = dsn();
  const appPassword = process.env.POSTGRES_APP_PASSWORD;
  if (!appPassword) {
    console.error(
      "POSTGRES_APP_PASSWORD is not set; the application role cannot be given a credential."
    );
    process.exit(2);
  }

  const pg = (await import("pg")).default;
  const { migrate } = await import("./migrate.mjs");

  // ---------------------------------------------------------------- 1. migrate
  console.log("\n1. privileged connection and migrations");
  const owner = new pg.Client({ connectionString: ownerDsn });
  await owner.connect();
  check("privileged role connects over TCP", true);

  const applied = await migrate(owner, { log: (line) => console.log(`       ${line}`) });
  check("migrations apply (idempotent on a second run)", true, `${applied.length} applied`);

  const secondRun = await migrate(owner, {});
  check("re-running applies nothing", secondRun.length === 0, `applied ${secondRun.length}`);

  // ------------------------------------------------------------- 2. app role
  console.log("\n2. application role");
  // `003_roles.sql` already creates the role — WITHOUT a password, because a
  // secret does not belong in a committed .sql file. So "does the role exist" is
  // the wrong question: on a fresh database it always does, by the time
  // migrations have run. The question that matters is whether it has a usable
  // credential at all.
  //
  //   rolpassword IS NULL  -> never set. Provision one; this is the CI path.
  //   rolpassword set      -> a live deployment. Leave it ALONE.
  //
  // An earlier version ran ALTER ROLE ... PASSWORD unconditionally, which silently
  // re-credentialled a running application and broke it — the symptom appeared
  // much later as "password authentication failed" with nothing pointing here.
  const credential = (
    await owner.query(`SELECT rolpassword IS NULL AS unset FROM pg_authid WHERE rolname = $1`, [
      APP_ROLE,
    ])
  ).rows;

  if (credential.length === 0) {
    const createStatement = (
      await owner.query(
        `SELECT format('CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L', $1::text) AS stmt`,
        [appPassword]
      )
    ).rows[0].stmt;
    await owner.query(createStatement);
    console.log(`       created role ${APP_ROLE} with a credential`);
  } else if (credential[0].unset) {
    // `$1::text` is required: without the cast Postgres cannot infer the
    // parameter type inside format() and rejects it with "could not determine
    // data type of parameter $1".
    const setPassword = (
      await owner.query(`SELECT format('ALTER ROLE ${APP_ROLE} PASSWORD %L', $1::text) AS stmt`, [
        appPassword,
      ])
    ).rows[0].stmt;
    await owner.query(setPassword);
    console.log(`       role ${APP_ROLE} had no credential; set one`);
  } else {
    console.log(`       role ${APP_ROLE} already has a credential; left unchanged`);
  }

  // Asserted unconditionally, because these are not secrets: a role that became a
  // superuser would void every RLS policy at once.
  await owner.query(`ALTER ROLE ${APP_ROLE} NOSUPERUSER NOCREATEDB NOCREATEROLE`);

  const attrs = await owner.query(
    `SELECT rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = $1`,
    [APP_ROLE]
  );
  check("app role is not a superuser", attrs.rows[0]?.rolsuper === false);
  check("app role cannot create databases", attrs.rows[0]?.rolcreatedb === false);
  check("app role cannot create roles", attrs.rows[0]?.rolcreaterole === false);

  const appDsn = withCredentials(ownerDsn, APP_ROLE, appPassword);
  const app = new pg.Client({ connectionString: appDsn });
  try {
    await app.connect();
  } catch (err) {
    if (/password authentication failed/i.test(err.message)) {
      console.error(
        `\n  FAIL the application role already exists with a DIFFERENT password.\n` +
          `       This script will not overwrite a live credential. Pass the role's\n` +
          `       current password as POSTGRES_APP_PASSWORD, or drop the role so it\n` +
          `       is provisioned fresh.`
      );
      process.exit(1);
    }
    throw err;
  }
  check("app role authenticates over TCP", true);

  // ------------------------------------------------------------- 3. no DDL
  console.log("\n3. the app role cannot alter its own schema");
  let ddlRefused = false;
  try {
    await app.query(`CREATE TABLE verify_should_fail (id int)`);
  } catch (err) {
    ddlRefused = /permission denied|must be owner/i.test(err.message);
  }
  check("CREATE TABLE is refused with a permission error", ddlRefused);

  // --------------------------------------------------- 4/5/6. RLS over a wire
  console.log("\n4. row-level security, over the wire");
  // Seed as the owner, which bypasses RLS (that is the point of having two roles).
  for (const tenant of TENANTS) {
    await owner.query(
      `INSERT INTO tenants (id, name, domains, admin_password_hash)
       VALUES ($1, $1, '[]'::jsonb, 'x')
       ON CONFLICT (id) DO NOTHING`,
      [tenant]
    );
    await owner.query(
      `INSERT INTO members
         (id, tenant_id, member_code, full_name, email, pin_code, tier_name,
          has_ai_access, subscription_status, expires_at)
       VALUES ($1, $2, $3, $1, $1 || '@example.test', 'x', 'Standard',
               false, 'active', '2030-01-01')
       ON CONFLICT DO NOTHING`,
      [`mem-${tenant}`, tenant, `CODE-${tenant}`]
    );
  }

  /** Runs `fn` as the app role inside a transaction scoped to `tenant`. */
  async function asTenant(tenant, fn) {
    await app.query("BEGIN");
    try {
      await app.query(`SET LOCAL ROLE ${APP_ROLE}`);
      await app.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
      return await fn();
    } finally {
      await app.query("ROLLBACK");
    }
  }

  const seenA = await asTenant(TENANTS[0], async () => {
    const r = await app.query("SELECT id FROM members ORDER BY id");
    return r.rows.map((row) => row.id);
  });
  check(
    "tenant A sees only its own member",
    seenA.length === 1 && seenA[0] === `mem-${TENANTS[0]}`,
    JSON.stringify(seenA)
  );

  const stolen = await asTenant(TENANTS[0], async () => {
    const r = await app.query("SELECT id FROM members WHERE id = $1", [`mem-${TENANTS[1]}`]);
    return r.rows.length;
  });
  check("tenant A cannot read tenant B's member by exact id", stolen === 0);

  const noTenant = await (async () => {
    await app.query("BEGIN");
    try {
      await app.query(`SET LOCAL ROLE ${APP_ROLE}`);
      const r = await app.query("SELECT count(*)::int AS n FROM members");
      return r.rows[0].n;
    } finally {
      await app.query("ROLLBACK");
    }
  })();
  check("an unset tenant sees zero rows (fails closed)", noTenant === 0, `saw ${noTenant}`);

  console.log("\n5. a write through the app role");
  const written = await asTenant(TENANTS[0], async () => {
    const id = `verify-lead-${Date.now()}`;
    await app.query(
      `INSERT INTO lead_inquiries (id, tenant_id, full_name, email, status)
       VALUES ($1, current_setting('app.tenant_id', true), 'Verify', 'verify@example.test', 'pending')`,
      [id]
    );
    const r = await app.query("SELECT id FROM lead_inquiries WHERE id = $1", [id]);
    return r.rows.length;
  });
  check("a row inserted with the tenant variable set is visible", written === 1);

  const foreignWrite = await (async () => {
    try {
      await asTenant(TENANTS[0], async () => {
        await app.query(
          `INSERT INTO lead_inquiries (id, tenant_id, full_name, email, status)
           VALUES ($1, $2, 'Wrong', 'wrong@example.test', 'pending')`,
          [`verify-evil-${Date.now()}`, TENANTS[1]]
        );
      });
      return false;
    } catch (err) {
      return /row-level security|violates/i.test(err.message);
    }
  })();
  check("inserting a row for another tenant is refused", foreignWrite);

  // ---------------------------------------------------------------- cleanup
  // Only this script's own rows: a verify job must not depend on an empty
  // database, and must not leave debris for the next run.
  await owner.query("DELETE FROM lead_inquiries WHERE id LIKE 'verify-%'");
  await owner.query("DELETE FROM members WHERE id = ANY($1)", [TENANTS.map((t) => `mem-${t}`)]);
  await owner.query("DELETE FROM tenants WHERE id = ANY($1)", [TENANTS]);
  await owner.end();
  await app.end();

  console.log(
    failures === 0 ? "\nall Postgres deployment checks passed" : `\n${failures} check(s) FAILED`
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(`\nverify-postgres failed: ${err.message}`);
  process.exit(1);
});
