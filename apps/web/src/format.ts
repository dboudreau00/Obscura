export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
export const formatDate = (when: number | string): string => day.format(new Date(when));

const month = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });
/** "2026-12" as "December 2026". */
export const formatMonth = (when: string): string => month.format(new Date(Number(when.slice(0, 4)), Number(when.slice(5)) - 1));

/** "3 files", "1 file". */
export const count = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export const today = (): string => new Date().toISOString().slice(0, 10);

/** Hand a file to the browser's downloads. */
export function save(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  // Not at once: a large download has only just begun to read it.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
