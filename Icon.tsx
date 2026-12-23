const paths = {
  dir: "M3 7V5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7ZM3 10h18",
  file: "M6 3h8l5 5v13H6ZM14 3v6h5",
  link: "M9 15 15 9M10 6l2-2a5 5 0 0 1 8 8l-2 2M14 18l-2 2a5 5 0 0 1-8-8l2-2",
  back: "m14 6-6 6 6 6",
  next: "m9 6 6 6-6 6",
  refresh: "M20 10A8 8 0 1 0 19 17M20 4v6h-6",
  recent: "M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2",
  stop: "M6 6h12v12H6z",
  search: "M17 17l4 4M18 11a7 7 0 1 1-14 0 7 7 0 1 1 14 0",
  remove: "M6 3h12v18l-6-4-6 4ZM9 9h6",
  discuss: "M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-9l-6 4v-4H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM8 9h8M8 12h4",
  drive: "M3 13 6 5h12l3 8M3 13h18v6H3zM16 16h1",
  home: "m3 11 9-8 9 8M5 10v10h14V10M10 20v-6h4v6",
  copy: "M8 8h12v13H8ZM4 16V3h12",
  pie: "M3 12a9 9 0 0 0 18 1H11V3a9 9 0 0 0-8 9ZM15 3v6h6a9 9 0 0 0-6-6z",
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden
      width="16"
      height="16"
      viewBox="0 0 24 24"
      stroke="currentColor"
      fill="none"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
