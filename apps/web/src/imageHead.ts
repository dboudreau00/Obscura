/**
 * What a picture says about itself in the first bytes of its file: what it is, how large, and which way up.
 *
 * Asked before anything is decoded. A file of a few kilobytes can claim to be 60,000 pixels wide and high, and whoever
 * believes it needs fourteen gigabytes. The name does not count either: a phone calls many things ".jpg".
 */

export interface ImageHead {
  type: "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "image/bmp" | "image/avif" | "image/heic";
  /** As it is stored, before it is turned. */
  width: number;
  height: number;
  /** Lies on its side, so that width and height change places when it is shown. */
  onItsSide: boolean;
}

/** "more" when the answer lies further down in the file. Null when this is nothing that is known here. */
export function readImageHead(bytes: Uint8Array): ImageHead | "more" | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));
  if (bytes.length < 32) return "more";

  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpeg(view, text);

  if (text(0, 8) === "\x89PNG\r\n\x1a\n") {
    return text(12, 4) === "IHDR" ? upright("image/png", view.getUint32(16), view.getUint32(20)) : null;
  }

  if (text(0, 6) === "GIF87a" || text(0, 6) === "GIF89a") return gif(view);

  if (text(0, 4) === "RIFF" && text(8, 4) === "WEBP") {
    const kind = text(12, 4);
    if (kind === "VP8X") return upright("image/webp", 1 + uint24(view, 24), 1 + uint24(view, 27));
    if (kind === "VP8 ") return upright("image/webp", view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
    if (kind === "VP8L") {
      const bits = view.getUint32(21, true);
      return upright("image/webp", 1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
    }
    return null;
  }

  if (text(0, 2) === "BM") {
    return view.getUint32(14, true) === 12
      ? upright("image/bmp", view.getUint16(18, true), view.getUint16(20, true))
      : upright("image/bmp", Math.abs(view.getInt32(18, true)), Math.abs(view.getInt32(22, true)));
  }

  if (text(4, 4) === "ftyp") return boxes(view, text);
  return null;
}

/** A picture without any width or height is none. */
const upright = (type: ImageHead["type"], width: number, height: number): ImageHead | null =>
  width > 0 && height > 0 ? { type, width, height, onItsSide: false } : null;

const uint24 = (view: DataView, at: number): number => view.getUint16(at, true) | (view.getUint8(at + 2) << 16);

type ReadText = (at: number, length: number) => string;

/** One segment after the other, until the one that has the size in it. */
function jpeg(view: DataView, text: ReadText): ImageHead | "more" | null {
  let onItsSide = false;
  let at = 2;
  for (;;) {
    if (at + 9 > view.byteLength) return "more";
    if (view.getUint8(at) !== 0xff) return null;
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) {
      at++; // padding
      continue;
    }
    const length = view.getUint16(at + 2);
    if (length < 2 || marker === 0xd9 || marker === 0xda) return null; // the end, or the picture itself, and no size before it
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      const head = upright("image/jpeg", view.getUint16(at + 7), view.getUint16(at + 5));
      return head && { ...head, onItsSide };
    }
    if (marker === 0xe1 && at + 2 + length > view.byteLength) return "more";
    if (marker === 0xe1 && length >= 8 && text(at + 4, 6) === "Exif\0\0") onItsSide = isOnItsSide(new DataView(view.buffer, view.byteOffset + at + 10, length - 8));
    at += 2 + length;
  }
}

/** What the camera has noted: 5 to 8 are the ways in which width and height change places. */
function isOnItsSide(exif: DataView): boolean {
  if (exif.byteLength < 8) return false;
  const little = exif.getUint16(0) === 0x4949;
  const directory = exif.getUint32(4, little);
  if (directory + 2 > exif.byteLength) return false;
  for (let i = 0, at = directory + 2; i < exif.getUint16(directory, little) && at + 12 <= exif.byteLength; i++, at += 12) {
    if (exif.getUint16(at, little) === 0x0112) return exif.getUint16(at + 8, little) >= 5;
  }
  return false;
}

/** The first frame can be larger than the whole picture says it is, and a decoder makes room for that. */
function gif(view: DataView): ImageHead | "more" | null {
  let width = view.getUint16(6, true);
  let height = view.getUint16(8, true);
  const colours = view.getUint8(10);
  let at = 13 + (colours & 0x80 ? 3 << ((colours & 7) + 1) : 0);
  for (;;) {
    if (at + 10 > view.byteLength) return "more";
    const block = view.getUint8(at);
    if (block === 0x2c) {
      width = Math.max(width, view.getUint16(at + 1, true) + view.getUint16(at + 5, true));
      height = Math.max(height, view.getUint16(at + 3, true) + view.getUint16(at + 7, true));
      return upright("image/gif", width, height);
    }
    if (block !== 0x21) return null;
    at += 2;
    for (;;) {
      if (at >= view.byteLength) return "more";
      const length = view.getUint8(at);
      at += 1 + length;
      if (length === 0) break;
    }
  }
}

/** AVIF and HEIC are files of boxes in boxes. Several of them can say how large something is, and the largest counts. */
function boxes(view: DataView, text: ReadText): ImageHead | "more" | null {
  const brand = text(8, 4);
  const type = brand === "avif" || brand === "avis" ? "image/avif" : "image/heic";
  let largest: ImageHead | null = null;
  let short = false;
  const read = (from: number, to: number, path: string): void => {
    for (let at = from; at + 8 <= to; ) {
      const length = view.getUint32(at);
      const name = text(at + 4, 4);
      const end = at + length;
      if (length < 8) return; // to the end of the file, or a length of 64 bits: neither has the answer in it
      if (end > view.byteLength) {
        short = true;
        return;
      }
      if (name === "ispe" && length >= 20) {
        const head = upright(type, view.getUint32(at + 12), view.getUint32(at + 16));
        if (head && (!largest || head.width * head.height > largest.width * largest.height)) largest = head;
      }
      if (name === "meta") read(at + 12, end, "meta");
      if ((name === "iprp" && path === "meta") || (name === "ipco" && path === "iprp")) read(at + 8, end, name);
      at = end;
    }
  };
  read(0, view.byteLength, "");
  return largest ?? (short ? "more" : null);
}
