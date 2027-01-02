/**
 * An offline area drawn as a polygon: checks the ring a client sent and lists
 * the tiles it touches. Longitudes run on past ±180°, so a ring across the
 * antimeridian is an ordinary one; it is split only when its columns are
 * folded back onto the world.
 */

import { segmentsMeet } from './enc-area.js';

/** [longitude, latitude] in degrees. */
export type AreaPoint = [number, number];
/** The corners in order, the first not repeated at the end. */
export type AreaRing = AreaPoint[];

export const MAX_RING_POINTS = 100;
const MAX_LAT = 85.0511287798066;

/** Tiles of one zoom level in XYZ: `[first, last]` columns and rows. */
export interface TileRange {
  columns: [number, number];
  rows: [number, number];
}

/** A position in tiles of a world `n` tiles wide. */
function project([lon, lat]: AreaPoint, n: number): AreaPoint {
  const rad = (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180;
  return [((lon + 180) / 360) * n, ((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2) * n];
}

const same = (a: AreaPoint, b: AreaPoint): boolean => a[0] === b[0] && a[1] === b[1];

function longitudes(ring: AreaRing): [number, number] {
  const lons = ring.map(([lon]) => lon);
  return [Math.min(...lons), Math.max(...lons)];
}

/** Drops repeated points, the closing one too, and moves the ring so it starts within ±180°. */
export function normalizeRing(points: readonly AreaPoint[]): AreaRing {
  const ring = points.filter((p, i) => !same(p, points[(i + 1) % points.length]));
  if (ring.length === 0) {
    return [];
  }
  const shift = 360 * Math.floor((longitudes(ring)[0] + 180) / 360);
  return ring.map(([lon, lat]) => [lon - shift, lat]);
}

/** Whether the corner at `b` turns straight back onto the edge that led to it. */
function foldsBack(a: AreaPoint, b: AreaPoint, c: AreaPoint): boolean {
  const [ux, uy, vx, vy] = [b[0] - a[0], b[1] - a[1], c[0] - b[0], c[1] - b[1]];
  return ux * vy - uy * vx === 0 && ux * vx + uy * vy < 0;
}

/** Why a normalized ring is no area, or null when it is one. */
export function ringProblem(ring: AreaRing): string | null {
  const n = ring.length;
  if (n < 3) {
    return 'The area needs at least three corners';
  }
  if (n > MAX_RING_POINTS) {
    return `The area has too many corners (at most ${String(MAX_RING_POINTS)})`;
  }
  const [west, east] = longitudes(ring);
  if (east - west > 360) {
    return 'The area is wider than the world';
  }
  // The map draws straight edges in Web Mercator, so that is where they must not cross.
  const points = ring.map((p) => project(p, 1));
  const at = (i: number): AreaPoint => points[i % n];
  for (let i = 0; i < n; i++) {
    if (foldsBack(at(i), at(i + 1), at(i + 2))) {
      return 'The edges of the area must not overlap';
    }
    for (let j = i + 2; j < n; j++) {
      const neighbours = i === 0 && j === n - 1;
      if (!neighbours && segmentsMeet(at(i), at(i + 1), at(j), at(j + 1))) {
        return 'The edges of the area must not cross';
      }
    }
  }
  return null;
}

/** The box around a normalized ring; west > east crosses the antimeridian. */
export function ringBbox(ring: AreaRing): [number, number, number, number] {
  const lats = ring.map(([, lat]) => lat);
  const [west, east] = longitudes(ring);
  const [south, north] = [Math.min(...lats), Math.max(...lats)];
  return east - west >= 360
    ? [-180, south, 180, north]
    : [west, south, east > 180 ? east - 360 : east, north];
}

/** Columns a span of positions touches, folded onto a world `n` tiles wide. */
function columnsOf([from, to]: [number, number], n: number): [number, number][] {
  const first = Math.floor(from);
  // A span that ends on a tile's border does not reach into the next one.
  const last = Math.max(first, Math.ceil(to) - 1);
  if (last - first + 1 >= n) {
    return [[0, n - 1]];
  }
  const start = first % n;
  const end = start + last - first;
  return end < n
    ? [[start, end]]
    : [
        [start, n - 1],
        [0, end - n]
      ];
}

/** Joins ranges that meet: positions that overlap, or columns with no more than `gap` between. */
function mergeRanges(ranges: [number, number][], gap: number): [number, number][] {
  const out: [number, number][] = [];
  for (const [first, last] of ranges.sort((a, b) => a[0] - b[0])) {
    const previous = out.at(-1);
    if (previous && first <= previous[1] + gap) {
      previous[1] = Math.max(previous[1], last);
    } else {
      out.push([first, last]);
    }
  }
  return out;
}

/** Every tile of a zoom level a ring touches, row by row and each once. */
export function* ringTiles(ring: AreaRing, zoom: number): Generator<TileRange> {
  const n = 2 ** zoom;
  const points = ring.map((p) => project(p, n));
  const edges = points.map((a, i) => {
    const b = points[(i + 1) % points.length];
    return a[1] <= b[1] ? [...a, ...b] : [...b, ...a];
  });
  const ys = points.map(([, y]) => y);
  const top = Math.max(0, Math.floor(Math.min(...ys)));
  const bottom = Math.min(n - 1, Math.max(top, Math.ceil(Math.max(...ys)) - 1));
  for (let row = top; row <= bottom; row++) {
    const spans: [number, number][] = [];
    // What lies inside on the row's upper border reaches the row between the edges.
    const crossings: number[] = [];
    for (const [x1, y1, x2, y2] of edges) {
      const at = (y: number): number => x1 + ((y - y1) / (y2 - y1)) * (x2 - x1);
      if (y1 <= row && y2 > row) {
        crossings.push(at(row));
      }
      if (y1 < row + 1 && y2 >= row) {
        const xs = y1 === y2 ? [x1, x2] : [at(Math.max(row, y1)), at(Math.min(row + 1, y2))];
        spans.push([Math.min(...xs), Math.max(...xs)]);
      }
    }
    crossings.sort((a, b) => a - b);
    for (let i = 0; i + 1 < crossings.length; i += 2) {
      spans.push([crossings[i], crossings[i + 1]]);
    }
    // Joined as positions first, so an edge along a tile's border belongs to the inside beside it.
    const columns = mergeRanges(spans, 0).flatMap((span) => columnsOf(span, n));
    for (const range of mergeRanges(columns, 1)) {
      yield { columns: range, rows: [row, row] };
    }
  }
}
