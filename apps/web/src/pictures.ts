/**
 * The decrypted pictures that are on the page, by the addresses the browser has given them.
 *
 * Whoever knows such an address can read the picture for as long as it is not taken back, so there is one place that
 * knows them all. Locking takes back every one before it does anything else.
 */

const shown = new Set<string>();

export function show(picture: Blob): string {
  const url = URL.createObjectURL(picture);
  shown.add(url);
  return url;
}

export function takeBack(url: string): void {
  shown.delete(url);
  URL.revokeObjectURL(url);
}

export function takeAllBack(): void {
  for (const url of [...shown]) takeBack(url);
}
