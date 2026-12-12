import sharp from "sharp";
import type { Metadata } from "sharp";

/**
 * Server-side image normalisation for profile pictures.
 *
 * ## Why the server does this and not the browser
 *
 * The gallery uploader already downscales in the browser (`MediaTab.tsx`), and
 * for an admin uploading venue photos that is fine: the admin is trusted and a
 * large image only costs disk. A profile picture is different — it is uploaded
 * for, or by, an ordinary member, and a browser-side resize is a courtesy, not a
 * control. Anyone can `curl` the endpoint. So the bound has to be enforced here,
 * on bytes the server has actually received.
 *
 * ## What it guarantees
 *
 *   * at most `AVATAR_MAX_EDGE` pixels on the long edge, never upscaled;
 *   * re-encoded, so the bytes stored are ones this library produced — not the
 *     uploader's file with its metadata intact;
 *   * EXIF stripped. A phone photo routinely carries GPS coordinates; a gym
 *     storing a member's home location because they sent a selfie is a data
 *     protection problem, not a disk problem. `rotate()` applies the EXIF
 *     orientation to the pixels first, so stripping it does not leave the photo
 *     sideways;
 *   * no animation, no multi-frame TIFF, no SVG. Output is always JPEG.
 *
 * SVG is excluded deliberately: it is a document format that can reference
 * external resources and has a history of parser vulnerabilities, and no gym
 * needs an SVG profile picture.
 */

/** Longest edge of the stored avatar, in pixels. */
export const AVATAR_MAX_EDGE = 512;
/** JPEG quality. Measured: 37 KiB for a 512 px avatar. */
export const AVATAR_JPEG_QUALITY = 82;
/** Largest upload accepted, before any decoding work is done. */
export const AVATAR_MAX_UPLOAD_BYTES = 12 * 1024 * 1024;

/** Formats `sharp` will decode for an avatar. Everything else is refused. */
const ALLOWED_INPUT = new Set(["jpeg", "png", "webp", "heif", "avif"]);

export interface ResizedImage {
  data: Buffer;
  mimeType: "image/jpeg";
  width: number;
  height: number;
  sizeBytes: number;
}

export class ImageRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageRejectedError";
  }
}

/**
 * Normalises an uploaded image into a stored avatar.
 *
 * Throws `ImageRejectedError` for anything that is not a usable picture, so the
 * caller can answer 415/413 without leaking a decoder stack trace.
 */
export async function resizeAvatar(input: Buffer | Uint8Array): Promise<ResizedImage> {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);

  if (buffer.byteLength === 0) {
    throw new ImageRejectedError("The uploaded file is empty.");
  }
  if (buffer.byteLength > AVATAR_MAX_UPLOAD_BYTES) {
    throw new ImageRejectedError(
      `The uploaded file is larger than ${Math.round(AVATAR_MAX_UPLOAD_BYTES / 1024 / 1024)} MB.`
    );
  }

  // `metadata()` reads the header only; it is cheap for a rejected file.
  let metadata: Metadata;
  try {
    metadata = await sharp(buffer, { animated: false }).metadata();
  } catch {
    throw new ImageRejectedError("The file is not a readable image.");
  }

  const format = metadata.format ?? "";
  if (!ALLOWED_INPUT.has(format)) {
    throw new ImageRejectedError(
      `Unsupported image format "${format || "unknown"}". Use JPEG, PNG, WebP or HEIF.`
    );
  }

  try {
    // `rotate()` with no argument applies the EXIF orientation to the pixels.
    // Doing it BEFORE stripping matters: `withMetadata(false)` alone would drop
    // the tag and leave a sideways photo.
    const output = await sharp(buffer, { animated: false })
      .rotate()
      .resize({
        width: AVATAR_MAX_EDGE,
        height: AVATAR_MAX_EDGE,
        fit: "inside",
        withoutEnlargement: true,
      })
      .jpeg({ quality: AVATAR_JPEG_QUALITY, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });

    return {
      data: output.data,
      mimeType: "image/jpeg",
      width: output.info.width,
      height: output.info.height,
      sizeBytes: output.data.byteLength,
    };
  } catch (err) {
    // A truncated or corrupt file decodes this far and then fails.
    throw new ImageRejectedError(
      `The image could not be processed: ${err instanceof Error ? err.message : "unknown error"}`
    );
  }
}
