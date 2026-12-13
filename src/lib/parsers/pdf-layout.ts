// PDF text streams can be ordered by drawing operations, including alternating
// lines from unrelated columns. Only reorder high-confidence horizontal runs.
export type GlyphRun = {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  eol: boolean;
  horizontal: boolean;
};

type Cell = { x: number; end: number; text: string };
type Row = { y: number; cells: Cell[] };
type Block = { layout: "stream" | "rows" | "column"; text: string; column?: number };

function groupCells(items: GlyphRun[]): Row[] {
  const bands: GlyphRun[][] = [];
  for (const item of items.filter(item => item.text.trim()).sort((a, b) => a.y - b.y || a.x - b.x)) {
    const band = bands[bands.length - 1];
    if (!band || Math.abs(band[0].y - item.y) > Math.min(2, Math.max(0.5, item.height * 0.2))) bands.push([item]);
    else band.push(item);
  }
  return bands.map(band => {
    const cells: Cell[] = [];
    for (const item of band.sort((a, b) => a.x - b.x)) {
      const previous = cells[cells.length - 1];
      if (!previous || item.x - previous.end >= Math.max(18, item.height * 1.8)) {
        cells.push({ x: item.x, end: item.x + item.width, text: item.text });
      } else {
        if (item.x - previous.end > Math.max(0.5, item.height * 0.12) &&
            !/\s$/.test(previous.text) && !/^\s/.test(item.text)) previous.text += " ";
        previous.text += item.text;
        previous.end = Math.max(previous.end, item.x + item.width);
      }
    }
    return { cells, y: band[0].y };
  });
}

function looksLikeColumns(row: Row, pageWidth: number) {
  const [left, right] = row.cells;
  return row.cells.length === 2 && left.x < pageWidth * 0.35 && right.x > pageWidth * 0.38 &&
    right.x < pageWidth * 0.76 && right.x - left.end > pageWidth * 0.035 &&
    row.cells.every(cell => cell.text.trim().split(/\s+/).length >= 4 && /\p{L}/u.test(cell.text));
}

export function readingOrder(items: GlyphRun[], pageWidth: number): Block[] {
  if (items.some(item => item.text.trim() && !item.horizontal)) {
    const text = items.map(item => item.text + (item.eol ? "\n" : "")).join("").trim();
    return text ? [{ layout: "stream", text }] : [];
  }
  const rows = groupCells(items);
  const blocks: Block[] = [];
  let ordinary: string[] = [];
  const flush = () => {
    if (ordinary.length) blocks.push({ layout: "rows", text: ordinary.join("\n").trim() });
    ordinary = [];
  };
  for (let i = 0; i < rows.length;) {
    const start = rows[i];
    let end = i;
    if (looksLikeColumns(start, pageWidth)) {
      while (end < rows.length && looksLikeColumns(rows[end], pageWidth) &&
        rows[end].cells.every((cell, c) => Math.abs(cell.x - start.cells[c].x) <= 6) &&
        (end === i || rows[end].y - rows[end - 1].y <= 40)) end++;
    }
    if (end - i >= 3) {
      flush();
      for (const c of [0, 1]) {
        const text = rows.slice(i, end).map(row => row.cells[c].text.trim()).join("\n");
        blocks.push({ layout: "column", column: c + 1, text });
      }
      i = end;
    } else {
      ordinary.push(start.cells.map(cell => cell.text.trim()).join("\t"));
      i++;
    }
  }
  flush();
  return blocks;
}
