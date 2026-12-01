import path from "path";
import exifr from "exifr";
import sharp from "sharp";

export const PHOTO_EXTS = [".jpg", ".jpeg", ".png", ".tif", ".tiff"];
export const VIDEO_EXTS = [".mp4", ".mov", ".lrv", ".ts"];
export const TELEMETRY_EXTS = [".srt"];

export type MediaType = "photo" | "panorama" | "video" | "telemetry";

export function mediaTypeForName(name: string): MediaType | null {
  const ext = path.extname(name).toLowerCase();
  if (PHOTO_EXTS.includes(ext)) return "photo";
  if (VIDEO_EXTS.includes(ext)) return "video";
  if (TELEMETRY_EXTS.includes(ext)) return "telemetry";
  return null;
}

export interface ImageInfo {
  lat: number | null;
  lng: number | null;
  altitude: number | null;
  width: number | null;
  height: number | null;
  takenAt: string | null;
  isPanorama: boolean;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Read GPS position, capture time and size from a photo. Never throws. */
export async function inspectImage(file: string): Promise<ImageInfo> {
  const info: ImageInfo = { lat: null, lng: null, altitude: null, width: null, height: null, takenAt: null, isPanorama: false };
  try {
    const meta = await sharp(file, { failOn: "none" }).metadata();
    const rotated = (meta.orientation ?? 1) >= 5;
    info.width = num(rotated ? meta.height : meta.width);
    info.height = num(rotated ? meta.width : meta.height);
  } catch {
    // unreadable header; leave size unknown
  }
  try {
    const exif = await exifr.parse(file, { gps: true, exif: true, tiff: true, xmp: true });
    if (exif) {
      info.lat = num(exif.latitude);
      info.lng = num(exif.longitude);
      info.altitude = num(exif.GPSAltitude) ?? num(Number(exif.AbsoluteAltitude));
      const taken = exif.DateTimeOriginal ?? exif.CreateDate;
      if (taken instanceof Date && !isNaN(taken.getTime())) info.takenAt = taken.toISOString();
      const projection = String(exif.ProjectionType ?? "").toLowerCase();
      const isTwoToOne = !!info.width && !!info.height && Math.abs(info.width / info.height - 2) < 0.01;
      info.isPanorama = projection === "equirectangular" || (isTwoToOne && exif.UsePanoramaViewer === true);
    }
  } catch {
    // no readable metadata
  }
  return info;
}

/** Write a small WebP preview so the browser never has to decode originals. */
export async function makeThumbnail(src: string, dest: string): Promise<boolean> {
  try {
    await sharp(src, { failOn: "none", limitInputPixels: false })
      .rotate()
      .resize(480, 480, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 72 })
      .toFile(dest);
    return true;
  } catch {
    return false;
  }
}
