/** Every sign in the console: one line each, on a field of 24. They stand next to words and are never read out. */

const SHAPES = {
  account: "M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0",
  arrow: "M3 12h17m-7-7 7 7-7 7",
  check: "M4 12l5 5L20 6",
  close: "M6 6l12 12M6 18 18 6",
  eye: "M2 12Q12-3 22 12Q12 27 2 12M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  eyeOff: "M2 12Q12-3 22 12Q12 27 2 12M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0M4 21 20 3",
  file: "M5 2h9l5 5v15H5zM14 2v6h5M9 12h6m-6 4h6",
  files: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  folder: "M2 6q0-2 2-2h5l3 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2z",
  import: "M12 3v13m-5-5 5 5 5-5M3 15v5h18v-5",
  menu: "M4 7h16M4 12h16M4 17h16",
  more: "M5 12h.1M12 12h.1M19 12h.1",
  move: "M3 8V4h6l3 3h9v13H3v-3M2 13h12m-4-4 4 4-4 4",
  next: "M9 6l6 6-6 6",
  open: "M5 19 19 5M6 5h13v13",
  photo: "M3 4h18v16H3zM3 17l6-6 5 5 3-3 4 4M16 8h1v1h-1z",
  plus: "M12 4v16M4 12h16",
  previous: "M15 6l-6 6 6 6",
  rename: "M4 16L17 3l4 4L8 20l-5 1zM14 6l4 4",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
  security: "M4 7h4m4 0h8M4 17h8m4 0h4M12 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M16 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  trash: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7",
  upload: "M12 16V3m-5 5 5-5 5 5M3 15v5h18v-5",
  video: "M3 5h18v14H3zM10 9v6l5-3z",
} as const;

export type IconName = keyof typeof SHAPES;

export const Icon = ({ name }: { name: IconName }) => (
  <svg className="glyph" data-icon={name} viewBox="0 0 24 24" aria-hidden focusable="false">
    <path d={SHAPES[name]} />
  </svg>
);
