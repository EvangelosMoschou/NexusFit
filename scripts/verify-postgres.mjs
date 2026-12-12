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
  // Idempotent, and deliberately WITHOUT a superuser attribute: the whole RLS
  // guarantee depends on this role never being one.
  await owner.query(
    `DO $$
     BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
         CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
       END IF;
     END
     $$;`
  );
  await owner.query(`ALTER ROLE ${APP_ROLE} NOSUPERUSER NOCREATEDB NOCREATEROLE`);
  // ALTER ROLE ... PASSWORD cannot take a bind parameter, so the value is spliced
  // through format(%L) by the server, which quotes it properly.
  // `$1::text`: without the cast Postgres cannot infer the parameter's type in a
  // `format(...)` call and rejects it with "could not determine data type of
  // parameter $1". Verified by running this.
  const alterStatement = (
    await owner.query(`SELECT format('ALTER ROLE ${APP_ROLE} PASSWORD %L', $1::text) AS stmt`, [
      appPassword,
    ])
  ).rows[0].stmt;
  await owner.query(alterStatement);

  const attrs = await owner.query(
    `SELECT rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = $1`,
    [APP_ROLE]
  );
  check("app role is not a superuser", attrs.rows[0]?.rolsuper === false);
  check("app role cannot create databases", attrs.rows[0]?.rolcreatedb === false);
  check("app role cannot create roles", attrs.rows[0]?.rolcreaterole === false);

  const appDsn = withCredentials(ownerDsn, APP_ROLE, appPassword);
  const app = new pg.Client({ connectionString: appDsn });
  await app.connect();
  // Honest label: this script PROVISIONS the credential above, so what this
  // proves is that the CREATE/ALTER ROLE path and the DSN form work over a real
  // connection — not that some pre-existing password is correct.
  check("app role authenticates with the credential just provisioned", true);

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
