/** Paths inside a vault: names joined by slashes, with an empty one for the top. */

export const join = (folder: string, name: string): string => (folder ? `${folder}/${name}` : name);
export const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
export const folderOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));

const IMAGES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  heic: "image/heic",
  heif: "image/heif",
};

const extension = (path: string): string => path.slice(path.lastIndexOf(".") + 1).toLowerCase();

/** The type of an image, or null for anything else. */
export const imageType = (path: string): string | null => IMAGES[extension(path)] ?? null;

const VIDEOS = new Set(["mp4", "m4v", "mov", "webm", "mkv", "avi", "3gp", "3g2", "mts", "m2ts", "mpg", "mpeg", "wmv", "flv", "ogv"]);

/**
 * What belongs on the page of photos. A drawing (.svg) does not: it is made and not taken, and a browser cannot make a
 * small picture of it in the background.
 */
export function mediumOf(path: string): "photo" | "video" | null {
  const type = extension(path);
  if (VIDEOS.has(type)) return "video";
  return type in IMAGES && type !== "svg" ? "photo" : null;
}
