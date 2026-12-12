import { NextRequest, NextResponse } from "next/server";
import { getRepository } from "@/lib/db";
import { authenticateMemberSession } from "@/lib/memberSessions";
import { resolveTenantIdFromHeaders } from "@/lib/tenants";

/**
 * The signed-in member's own profile picture.
 *
 * The admin endpoint (`/api/admin/members/avatar`) is guarded by the admin
 * session; this one is guarded by the member session and can only ever return
 * **the caller's own** picture. There is no member id in the query string on
 * purpose: a parameter here would be an object reference a member could edit, and
 * the natural bug is one member viewing another's face.
 *
 * Uploads deliberately stay admin-only. A member changing their own photo would
 * need moderation before it appears on a gym's check-in screen, so that is a
 * product decision rather than something to guess at here.
 */

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const tenantId = resolveTenantIdFromHeaders(req.headers);
  const session = await authenticateMemberSession(req, tenantId);
  if (!session) {
    return NextResponse.json({ success: false, error: "Not authenticated" }, { status: 401 });
  }

  const avatar = await getRepository(tenantId).getMemberAvatar(session.memberId);
  if (!avatar) {
    // No picture is a normal state, not an error the client should surface.
    return NextResponse.json(
      { success: false, error: "Δεν υπάρχει φωτογραφία." },
      { status: 404, headers: { "Cache-Control": "no-store" } }
    );
  }

  const etag = `"${new Date(avatar.updated_at).getTime()}"`;
  if (req.headers.get("if-none-match") === etag) {
    return new NextResponse(null, { status: 304, headers: { ETag: etag } });
  }

  return new NextResponse(new Uint8Array(avatar.data), {
    status: 200,
    headers: {
      "Content-Type": avatar.mime_type,
      "Content-Length": String(avatar.size_bytes),
      // Private: a member's own face is not shareable content.
      "Cache-Control": "private, max-age=300",
      ETag: etag,
    },
  });
}
