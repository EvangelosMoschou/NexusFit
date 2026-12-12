import { NextResponse } from "next/server";
import { checkRoleBoundary } from "@/lib/db/postgres/roleGuard";

export const dynamic = "force-dynamic";

/**
 * Liveness and configuration health.
 *
 * The `role` block is not decoration. If the application is connected as a
 * superuser, Row Level Security is bypassed and every tenant can read every
 * other tenant's data — so this answers **503**, which fails the container
 * healthcheck in the shipped Compose stack and keeps traffic away from a
 * deployment that would leak. An uptime probe that only checks `ok` still works.
 */
export async function GET() {
  const boundary = await checkRoleBoundary();

  const body = {
    // `success` keeps the standard envelope; `ok` is retained so existing uptime
    // probes that check it keep working.
    success: true,
    ok: boundary.ok,
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    database: {
      role: boundary.role,
      tenantIsolation: boundary.ok ? "enforced" : "NOT ENFORCED",
      detail: boundary.detail,
    },
  };

  return NextResponse.json(body, { status: boundary.ok ? 200 : 503 });
}
