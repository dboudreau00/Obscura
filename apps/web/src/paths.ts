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

/** The type of an image, or null for anything else. */
export const imageType = (path: string): string | null => IMAGES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? null;
