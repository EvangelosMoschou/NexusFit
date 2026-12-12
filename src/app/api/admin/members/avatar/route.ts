import { NextRequest, NextResponse } from "next/server";
import { getRepository } from "@/lib/db";
import { adminRoute } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { ImageRejectedError, AVATAR_MAX_UPLOAD_BYTES, resizeAvatar } from "@/lib/images";

/**
 * A member's profile picture, as set by an admin.
 *
 * WHY THE RESIZE HAPPENS HERE AND NOT IN THE BROWSER
 *
 * The gallery uploader downsizes in the browser, which is fine for venue photos
 * uploaded by a trusted admin. A member's picture is different: the bound has to
 * hold against bytes the server actually received, because anyone with an admin
 * session can post anything to this endpoint. `resizeAvatar` re-encodes, so what
 * is stored is a JPEG this server produced — bounded in pixels, bounded in bytes,
 * and stripped of the EXIF metadata (including GPS) a phone photo carries.
 *
 * WHY IT IS NOT THE GALLERY PATH
 *
 * `/api/media` keeps venue photos at full resolution on purpose: they are shown
 * across the site at full width. Only this endpoint and this table are resized.
 */

/** Reads the body, refusing anything larger than the decoder will ever accept. */
async function readUpload(req: NextRequest): Promise<Buffer | NextResponse> {
  const length = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(length) && length > AVATAR_MAX_UPLOAD_BYTES) {
    return NextResponse.json(
      {
        success: false,
        error: `Το αρχείο είναι μεγαλύτερο από ${Math.round(AVATAR_MAX_UPLOAD_BYTES / 1024 / 1024)} MB.`,
      },
      { status: 413 }
    );
  }

  const contentType = req.headers.get("content-type") ?? "";
  try {
    if (contentType.includes("multipart/form-data")) {
      const form = await req.formData();
      const file = form.get("file");
      if (!(file instanceof File)) {
        return NextResponse.json({ success: false, error: "Δεν βρέθηκε αρχείο." }, { status: 400 });
      }
      if (file.size > AVATAR_MAX_UPLOAD_BYTES) {
        return NextResponse.json(
          { success: false, error: "Το αρχείο είναι πολύ μεγάλο." },
          { status: 413 }
        );
      }
      return Buffer.from(await file.arrayBuffer());
    }

    // A raw body is accepted so the endpoint is easy to drive from a script.
    const body = Buffer.from(await req.arrayBuffer());
    if (body.byteLength === 0) {
      return NextResponse.json({ success: false, error: "Κενό αρχείο." }, { status: 400 });
    }
    // The content-length check above is advisory — a chunked request, or an
    // in-process caller, arrives without it. The real bound is measured on the
    // bytes that actually arrived, before the decoder sees them.
    if (body.byteLength > AVATAR_MAX_UPLOAD_BYTES) {
      return NextResponse.json(
        {
          success: false,
          error: `Το αρχείο είναι μεγαλύτερο από ${Math.round(AVATAR_MAX_UPLOAD_BYTES / 1024 / 1024)} MB.`,
        },
        { status: 413 }
      );
    }
    return body;
  } catch {
    return NextResponse.json(
      { success: false, error: "Το σώμα του αιτήματος δεν ήταν αναγνώσιμο." },
      { status: 400 }
    );
  }
}

export const POST = adminRoute(async (req, tenantId, staff) => {
  const memberId = req.nextUrl.searchParams.get("memberId");
  if (!memberId) {
    return NextResponse.json({ success: false, error: "Λείπει το memberId." }, { status: 400 });
  }

  const repo = getRepository(tenantId);
  // Confirm the member exists IN THIS TENANT before storing anything, so a
  // mistyped id cannot leave an orphan row or leak whether another gym has it.
  const member = await repo.getMemberById(memberId);
  if (!member) {
    return NextResponse.json({ success: false, error: "Member not found" }, { status: 404 });
  }

  const upload = await readUpload(req);
  if (upload instanceof NextResponse) return upload;

  try {
    const resized = await resizeAvatar(upload);

    const saved = await repo.setMemberAvatar({
      memberId,
      data: resized.data,
      mimeType: resized.mimeType,
      width: resized.width,
      height: resized.height,
      sizeBytes: resized.sizeBytes,
    });
    if (!saved) {
      return NextResponse.json(
        { success: false, error: "Η φωτογραφία δεν αποθηκεύτηκε." },
        { status: 500 }
      );
    }

    // The uploaded size is recorded because it is the evidence that the resize
    // ran, and it is not recoverable from the stored row afterwards.
    await writeAudit(req, tenantId, staff, "member.avatar.updated", "member", memberId, {
      uploadedBytes: upload.byteLength,
      storedBytes: resized.sizeBytes,
      width: resized.width,
      height: resized.height,
    });

    return NextResponse.json({
      success: true,
      avatar: {
        url: `/api/admin/members/avatar?memberId=${encodeURIComponent(memberId)}`,
        width: resized.width,
        height: resized.height,
        sizeBytes: resized.sizeBytes,
      },
    });
  } catch (err) {
    if (err instanceof ImageRejectedError) {
      // A bad upload is the client's problem, not a server fault: 415, with the
      // reason, rather than a 500 and a stack trace.
      return NextResponse.json({ success: false, error: err.message }, { status: 415 });
    }
    throw err;
  }
}, "Η φωτογραφία δεν αποθηκεύτηκε.");

export const DELETE = adminRoute(async (req, tenantId, staff) => {
  const memberId = req.nextUrl.searchParams.get("memberId");
  if (!memberId) {
    return NextResponse.json({ success: false, error: "Λείπει το memberId." }, { status: 400 });
  }

  const removed = await getRepository(tenantId).deleteMemberAvatar(memberId);
  if (removed) {
    await writeAudit(req, tenantId, staff, "member.avatar.deleted", "member", memberId);
  }

  return NextResponse.json({ success: true, removed });
}, "Η φωτογραφία δεν διαγράφηκε.");

/**
 * Serves the stored picture.
 *
 * Cookie-authenticated by `adminRoute`, so an `<img src>` works directly — an
 * `<img>` cannot send an Authorization header, which is the usual reason a
 * private image endpoint ends up "temporarily" public. It is not public here.
 *
 * `ETag` is the row's `updated_at`: re-uploading the same member replaces the
 * bytes, and a cached copy must not outlive that. Returning 304 on a match means
 * a roster of photos costs one header exchange per member, not a blob each.
 */
export const GET = adminRoute(async (req, tenantId) => {
  const memberId = req.nextUrl.searchParams.get("memberId");
  if (!memberId) {
    return NextResponse.json({ success: false, error: "Λείπει το memberId." }, { status: 400 });
  }

  const avatar = await getRepository(tenantId).getMemberAvatar(memberId);
  if (!avatar) {
    return NextResponse.json({ success: false, error: "Δεν υπάρχει φωτογραφία." }, { status: 404 });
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
      // Private: a member's face is not shareable content, and the URL is
      // guessable from the member id, so no intermediate cache may keep it.
      "Cache-Control": "private, max-age=300",
      ETag: etag,
    },
  });
}, "Η φωτογραφία δεν φορτώθηκε.");
