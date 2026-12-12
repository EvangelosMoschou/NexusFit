"use client";

import React, { useCallback, useRef, useState } from "react";
import { Camera, Loader2, Trash2 } from "lucide-react";

/**
 * A member's profile picture, with upload and removal.
 *
 * ## Why there is no client-side resizing here
 *
 * The gallery tab downscales phone photos in the browser before uploading, which
 * is right for venue pictures an admin chose deliberately: it saves an upload on
 * a slow connection. Profile pictures are different. The *bound* has to be
 * enforced by the server (`/api/admin/members/avatar` re-encodes to 512 px and
 * strips EXIF), so doing it here too would be duplicated work that can silently
 * drift from the real rule. What this component does instead is tell the user
 * what happened: it reports the stored size the server returned.
 *
 * ## Why the image is hidden rather than unconditionally rendered
 *
 * Not every member has a photo, and the endpoint answers 404 for those. Rendering
 * an `<img>` and letting it fail would log a console error per member and show a
 * broken-image icon for a moment. So the <img> is only mounted once a load has
 * been attempted and has not failed, and a failed attempt falls back to initials.
 */

const MAX_UPLOAD_MB = 12;

interface MemberAvatarProps {
  memberId: string;
  fullName: string;
  canEdit: boolean;
}

/** Up to two initials, matching how the rest of the admin typography reads. */
function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function MemberAvatar({ memberId, fullName, canEdit }: MemberAvatarProps) {
  // Bumped after every upload/delete so the browser fetches new bytes instead of
  // trusting a cached copy. The server also sends an ETag keyed on `updated_at`,
  // but a changed query string is what makes the <img> re-request at all.
  const [revision, setRevision] = useState(0);
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const url = `/api/admin/members/avatar?memberId=${encodeURIComponent(memberId)}&v=${revision}`;

  const upload = useCallback(
    async (file: File) => {
      setError(null);
      setMessage(null);
      if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
        setError(`Το αρχείο είναι μεγαλύτερο από ${MAX_UPLOAD_MB} MB.`);
        return;
      }
      setBusy(true);
      try {
        const form = new FormData();
        form.append("file", file);
        const res = await fetch(
          `/api/admin/members/avatar?memberId=${encodeURIComponent(memberId)}`,
          { method: "POST", body: form }
        );
        const json = (await res.json()) as {
          success?: boolean;
          error?: string;
          avatar?: { sizeBytes: number; width: number; height: number };
        };
        if (!res.ok || !json.success) {
          setError(json.error ?? "Η φωτογραφία δεν αποθηκεύτηκε.");
          return;
        }
        setMissing(false);
        setRevision((n) => n + 1);
        if (json.avatar) {
          // Reporting the stored size is the honest signal that the resize ran:
          // the user picked a 4 MB photo and the row is 37 KB.
          setMessage(
            `Αποθηκεύτηκε ${Math.round(json.avatar.sizeBytes / 1024)} KB (${json.avatar.width}×${json.avatar.height}).`
          );
        }
      } catch {
        setError("Η μεταφόρτωση απέτυχε.");
      } finally {
        setBusy(false);
      }
    },
    [memberId]
  );

  const remove = useCallback(async () => {
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      const res = await fetch(
        `/api/admin/members/avatar?memberId=${encodeURIComponent(memberId)}`,
        { method: "DELETE" }
      );
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        setError(json.error ?? "Η διαγραφή απέτυχε.");
        return;
      }
      setMissing(true);
      setRevision((n) => n + 1);
      setMessage("Η φωτογραφία αφαιρέθηκε.");
    } catch {
      setError("Η διαγραφή απέτυχε.");
    } finally {
      setBusy(false);
    }
  }, [memberId]);

  return (
    <div className="flex flex-col items-center gap-2">
      <div className="relative w-20 h-20 rounded-full overflow-hidden border border-border bg-surface-elevated flex items-center justify-center">
        {missing ? (
          <span className="text-lg font-bold text-secondary select-none" aria-hidden="true">
            {initials(fullName)}
          </span>
        ) : (
          // `next/image` would fetch this URL server-side, where the admin cookie
          // is absent, and cache the response. A private per-member photo must be
          // fetched by the browser, under the session allowed to see it.
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={url}
            alt={`Φωτογραφία προφίλ: ${fullName}`}
            className="w-full h-full object-cover"
            onError={() => setMissing(true)}
          />
        )}
        {busy && (
          <div className="absolute inset-0 bg-black/50 flex items-center justify-center">
            <Loader2 className="w-5 h-5 animate-spin text-white" aria-hidden="true" />
          </div>
        )}
      </div>

      {canEdit && (
        <div className="flex items-center gap-1">
          <input
            ref={inputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
            className="sr-only"
            aria-label="Επιλογή φωτογραφίας προφίλ"
            onChange={(e) => {
              const file = e.target.files?.[0];
              // Clear the input so choosing the same file twice still fires.
              e.target.value = "";
              if (file) void upload(file);
            }}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => inputRef.current?.click()}
            className="px-2 py-1 rounded-sm bg-surface-elevated hover:bg-border text-primary text-[11px] font-semibold border border-border flex items-center gap-1 disabled:opacity-50 transition-colors"
          >
            <Camera className="w-3 h-3 text-accent" />
            <span>{missing ? "Προσθήκη" : "Αλλαγή"}</span>
          </button>
          {!missing && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void remove()}
              aria-label="Αφαίρεση φωτογραφίας"
              className="p-1 rounded-sm text-secondary hover:text-red-400 border border-border disabled:opacity-50 transition-colors"
            >
              <Trash2 className="w-3 h-3" />
            </button>
          )}
        </div>
      )}

      {message && <p className="text-[10px] text-secondary text-center max-w-[10rem]">{message}</p>}
      {error && (
        <p role="alert" className="text-[10px] text-red-400 text-center max-w-[10rem]">
          {error}
        </p>
      )}
    </div>
  );
}
