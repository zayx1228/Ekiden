import type { GitCommit } from "./contracts.js";

interface Track {
  id: string;
  color: number;
}
interface Edge {
  from: number;
  to: number;
  color: number;
}
export interface GraphRow {
  commit: GitCommit;
  column: number;
  color: number;
  above: Edge[];
  below: Edge[];
}

// Each open lane is the next ancestor expected along that path. First parents
// inherit their child's color. A shared parent occupies only one lane.
export function layoutHistory(commits: readonly GitCommit[]) {
  const rows: GraphRow[] = [];
  const lanes: Track[] = [];
  let width = 1,
    palette = 0;
  for (const commit of commits) {
    let column = lanes.findIndex((t) => t.id === commit.id);
    const above = lanes.map(({ color }, i) => ({ from: i, to: i, color }));
    if (column < 0) {
      column = lanes.length;
      lanes.push({ id: commit.id, color: palette++ });
    }
    width = Math.max(width, lanes.length);
    const before = lanes.slice();
    const [node] = lanes.splice(column, 1);
    const color = node!.color;
    const parents = [...new Set(commit.parents)];
    let insert = column;
    for (const [i, id] of parents.entries()) {
      const existing = lanes.findIndex((t) => t.id === id);
      if (existing < 0) lanes.splice(insert++, 0, { id, color: i === 0 ? color : palette++ });
      else if (i === 0 && existing >= column) {
        // A side branch may reach the fork before the main line does.
        lanes.splice(existing, 1);
        lanes.splice(insert++, 0, { id, color });
      }
    }
    width = Math.max(width, lanes.length);
    const dest = new Map(lanes.map(({ id }, i) => [id, i]));
    const below: Edge[] = [];
    before.forEach((track, i) => {
      if (i !== column) below.push({ from: i, to: dest.get(track.id)!, color: track.color });
    });
    for (const id of parents) {
      const to = dest.get(id)!;
      below.push({ from: column, to, color: lanes[to]!.color });
    }
    rows.push({ commit, column, color, above, below });
  }
  return { rows, width };
}

const colors = ["var(--accent)", "#1ba883", "#da822a", "#cb5caa", "#359ec7", "#769733", "#d95d69"];
const ink = (i: number) => colors[i % colors.length]!;
const x = (i: number) => 12 + i * 15;
const ns = "http://www.w3.org/2000/svg";
export function drawGraph(row: GraphRow, width: number, head: boolean) {
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(width * 15 + 10));
  svg.setAttribute("height", "44");
  svg.setAttribute("aria-hidden", "true");
  const segment = ({ from, to, color }: Edge, y: number) => {
    const path = document.createElementNS(ns, "path");
    path.setAttribute(
      "d",
      "M" +
        x(from) +
        " " +
        y +
        " C" +
        x(from) +
        " " +
        (y + 12) +
        " " +
        x(to) +
        " " +
        (y + 10) +
        " " +
        x(to) +
        " " +
        (y + 22),
    );
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", ink(color));
    path.setAttribute("stroke-width", "2");
    svg.append(path);
  };
  row.above.forEach((e) => segment(e, 0));
  row.below.forEach((e) => segment(e, 22));
  const dot = document.createElementNS(ns, "circle");
  dot.setAttribute("cx", String(x(row.column)));
  dot.setAttribute("cy", "22");
  dot.setAttribute("r", head ? "5.5" : "4");
  dot.setAttribute("stroke", ink(row.color));
  dot.setAttribute("stroke-width", head ? "3" : "2");
  dot.setAttribute(
    "fill",
    row.commit.parents.length > 1 || head ? "var(--surface)" : ink(row.color),
  );
  svg.append(dot);
  return svg;
}
