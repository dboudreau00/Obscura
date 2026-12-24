/** The little picture in front of a name. */

export function Glyph({ kind }: { kind: "folder" | "file" | "image" | "video" }) {
  return (
    <svg className="glyph" viewBox="0 0 20 20" aria-hidden>
      {kind === "folder" && <path d="M2.5 5.5a1.5 1.5 0 0 1 1.5-1.5h3.6l1.9 2H16a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5z" />}
      {kind === "file" && <path d="M4.5 2.5h7l4 4v11h-11zM11.5 2.5v4h4" />}
      {kind === "video" && <path d="M3 4h14v12H3zM8.3 7.3v5.4l4.4-2.7z" />}
      {kind === "image" && <path d="M3 4h14v12H3zM3.5 13.5l3.7-4 3 3 2.3-2 4 3.5M13.2 7.3h.1" />}
    </svg>
  );
}
