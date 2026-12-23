import { useMemo, useState } from "react";
import { formatBytes, type Slice } from "./model";

export type { Slice } from "./model";
type Props = {
  items: Slice[];
  title: string;
  total: number;
  partial?: boolean;
  selected: string | null;
  onHover: (path: string | null) => void;
  onPick: (path: string) => void;
  onUp: () => void;
  canUp: boolean;
};

const colors = ["#10b6a2", "#4b8bf5", "#9768ed", "#fa934c", "#e85e89", "#65b94e", "#24acd9", "#d5aa24"];
export const colorFor = (index: number) => colors[index % colors.length]!;

const turn = Math.PI * 2;
const point = (r: number, a: number) => `${(r * Math.sin(a)).toFixed(3)} ${(-r * Math.cos(a)).toFixed(3)}`;

// Two half-arcs also handle a single directory occupying the entire ring.
function wedge(start: number, end: number, inner: number, outer: number) {
  const middle = (start + end) / 2;
  const arc = (r: number, a: number, clockwise: number) => `A${r} ${r} 0 0 ${clockwise} ${point(r, a)}`;
  return `M${point(outer, start)}${arc(outer, middle, 1)}${arc(outer, end, 1)}L${point(inner, end)}${arc(inner, middle, 0)}${arc(inner, start, 0)}Z`;
}

type Sector = {
  path: string | null;
  name: string;
  bytes: number;
  color: string;
  depth: number;
  start: number;
  end: number;
};

function layout(items: Slice[], total: number) {
  const sectors: Sector[] = [];
  let levels = 1;
  function ring(rows: Slice[], size: number, start: number, span: number, depth: number, parentColor?: string) {
    const known = rows.reduce((sum, item) => sum + item.bytes, 0);
    if (!known) return;
    const scale = span / Math.max(size, known);
    let cursor = start;
    let small = 0;
    let count = 0;
    for (const [index, item] of rows.entries()) {
      if (!item.bytes) continue;
      const width = item.bytes * scale;
      // Group sub-pixel siblings within their own parent. This bounds the
      // geometry even when one directory holds hundreds of thousands of files.
      if (width < turn / 144) {
        small += item.bytes;
        count++;
        continue;
      }
      const color = parentColor
        ? `color-mix(in srgb, ${parentColor}, white ${[22, 6, 33, 13][index % 4]}%)`
        : colorFor(index);
      sectors.push({
        path: item.path,
        name: item.name,
        bytes: item.bytes,
        color,
        depth,
        start: cursor,
        end: cursor + width,
      });
      if (depth < 2 && item.children?.length) ring(item.children, item.bytes, cursor, width, depth + 1, color);
      cursor += width;
    }
    if (small) {
      sectors.push({
        path: null,
        name: `${count.toLocaleString("en-US")} more`,
        bytes: small,
        color: parentColor ?? "#8997ac",
        depth,
        start: cursor,
        end: cursor + small * scale,
      });
    }
    levels = Math.max(levels, depth + 1);
  }
  ring(items, total, 0, turn, 0);
  const step = 73 / levels;
  return sectors.map((sector) => {
    const inner = 72 + sector.depth * step;
    return { ...sector, d: wedge(sector.start, sector.end, inner, inner + step) };
  });
}

function percentage(bytes: number, total: number) {
  const share = (100 * bytes) / total;
  if (share > 0 && share < 0.1) return "< 0.1%";
  return `${share.toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;
}

export function DiskMap({ items, title, total, partial, selected, onHover, onPick, onUp, canUp }: Props) {
  const sectors = useMemo(() => layout(items, total), [items, total]);
  const [hover, setHover] = useState<string | number | null>(null);
  const active =
    typeof hover === "number" ? sectors[hover] : sectors.find((s) => s.path && s.path === (hover ?? selected));
  const focus = active ?? (selected ? items.find((item) => item.path === selected) : undefined);
  const name = focus?.name ?? title;
  const measured = !total && partial ? "…" : (partial ? "≥ " : "") + formatBytes(total);
  const size = focus ? formatBytes(focus.bytes) : measured;
  const share = focus && total > 0 ? percentage(focus.bytes, total) : "";
  const reset = () => {
    setHover(null);
    onHover(null);
  };

  return (
    <div
      style={{
        width: "100%",
        maxWidth: 300,
        aspectRatio: "1",
        marginInline: "auto",
        position: "relative",
        containerType: "inline-size",
        userSelect: "none",
      }}
    >
      <svg
        viewBox="-150 -150 300 300"
        style={{ display: "block", width: "100%" }}
        role="img"
        aria-label={`${title}, ${measured}`}
        onMouseLeave={reset}
      >
        <circle r={108.5} fill="none" stroke="currentColor" strokeWidth={73} opacity={0.055} />
        {sectors.map((sector, index) => {
          const { path, d, color, start, end } = sector;
          const related = !active || (start < active.end && active.start < end);
          return (
            <path
              key={path ?? index}
              d={d}
              fill={color}
              stroke="var(--background, Canvas)"
              strokeWidth={2}
              strokeLinejoin="round"
              style={{
                cursor: path ? "pointer" : "default",
                opacity: related ? 1 : hover === null ? 0.8 : 0.48,
                transition: "opacity 100ms ease-out",
              }}
              onMouseEnter={() => {
                setHover(path ?? index);
                onHover(path);
              }}
              onClick={() => {
                if (path) {
                  reset();
                  onPick(path);
                }
              }}
            >
              <title>{`${sector.name} · ${formatBytes(sector.bytes)}`}</title>
            </path>
          );
        })}
      </svg>
      <button
        type="button"
        disabled={!canUp}
        onClick={onUp}
        onMouseEnter={reset}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") event.stopPropagation();
        }}
        title={canUp ? "Up one level" : title}
        aria-label={canUp ? "Up one level" : title}
        style={{
          position: "absolute",
          inset: "23%",
          margin: "auto",
          width: "46%",
          height: "46%",
          background: "transparent",
          padding: 0,
          border: "none",
          borderRadius: "50%",
          color: "inherit",
          opacity: 1,
          cursor: canUp ? "pointer" : "default",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: "1.4cqw",
          lineHeight: 1.15,
        }}
      >
        <span
          dir="auto"
          style={{
            maxWidth: "85%",
            textOverflow: "ellipsis",
            overflow: "hidden",
            whiteSpace: "nowrap",
            fontSize: "clamp(11px, 4.8cqw, 14px)",
            opacity: 0.84,
          }}
        >
          {name}
        </span>
        <strong
          style={{
            whiteSpace: "nowrap",
            fontWeight: 650,
            letterSpacing: "-0.035em",
            fontSize: size.length > 9 ? "6cqw" : "7.5cqw",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {size}
        </strong>
        {(share || canUp) && (
          <span style={{ fontSize: "clamp(11px, 4.5cqw, 13px)", opacity: 0.75 }}>{share || "↑ Up"}</span>
        )}
      </button>
    </div>
  );
}
