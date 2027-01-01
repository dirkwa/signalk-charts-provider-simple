/**
 * Which ENC cells reach an area: the ones in the shared ENC store, for a
 * reader that needs only the cells around the vessel, and the ENC index
 * units to download for an area the store does not cover yet. Pure: the
 * store and the index are passed in.
 *
 * A cell's extent comes from the ENC index: the outline of its own unit, or
 * for a NOAA cell, which NOAA's band-4 boxes list, the outlines of the units
 * that list it. A unit's box alone is not enough: a cell covering scattered
 * spots, such as a buoy overlay of a whole river system, has a box that
 * reaches far from any of them. A cell the index does not know is taken to
 * reach every area, so a reader never misses one.
 */

import path from 'node:path';

import type { EncIndexUnitRead, EncOutline } from '../catalog/enc-index-schema.js';
import { OUTLINE_TOLERANCE } from '../catalog/enc-outline.js';
import type { EncIndexLookup } from './enc-chart-set.js';
import { parseCellVersion } from './enc-chart-set.js';
import type { EncCollection } from './enc-store.js';

/** `[west, south, east, north]` in degrees; west > east crosses the antimeridian. */
export type AreaBbox = readonly [number, number, number, number];

/** A stored cell that reaches an area. */
export interface EncAreaCell {
  /** The collection it is read from. */
  collection: string;
  cell: string;
  version?: string;
  /** Absolute path of its `.000` file; its updates are beside it. */
  base: string;
  /** Its extent from the ENC index; none when the index does not know it. */
  bbox?: AreaBbox;
}

type Lookup = Pick<EncIndexLookup, 'noaaUnits' | 'otherUnits'>;

/** `[west, east]` spans of a box in longitude, two when it crosses the antimeridian. */
function spans([west, , east]: AreaBbox): [number, number][] {
  return west <= east
    ? [[west, east]]
    : [
        [west, 180],
        [-180, east]
      ];
}

export function bboxesMeet(a: AreaBbox, b: AreaBbox): boolean {
  if (a[1] > b[3] || b[1] > a[3]) {
    return false;
  }
  return spans(a).some(([aw, ae]) => spans(b).some(([bw, be]) => aw <= be && bw <= ae));
}

function union(a: AreaBbox | undefined, b: AreaBbox): AreaBbox {
  if (!a) {
    return b;
  }
  // With a box across the antimeridian, every longitude: wider than needed,
  // but a cell is never left out of an area it reaches.
  if (a[0] > a[2] || b[0] > b[2]) {
    return [-180, Math.min(a[1], b[1]), 180, Math.max(a[3], b[3])];
  }
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

type Position = readonly [number, number];
type Box = readonly [number, number, number, number];

/** The area as boxes west <= east, two when it crosses the antimeridian. */
function boxes(bbox: AreaBbox): Box[] {
  return spans(bbox).map(([west, east]) => [west, bbox[1], east, bbox[3]] as const);
}

function inBox([lon, lat]: Position, [west, south, east, north]: Box): boolean {
  return lon >= west && lon <= east && lat >= south && lat <= north;
}

function inRing([lon, lat]: Position, ring: readonly Position[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function cross(o: Position, a: Position, b: Position): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function segmentsMeet(a: Position, b: Position, c: Position, d: Position): boolean {
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  return (
    ((d1 >= 0 && d2 <= 0) || (d1 <= 0 && d2 >= 0)) && ((d3 >= 0 && d4 <= 0) || (d3 <= 0 && d4 >= 0))
  );
}

function ringMeetsBox(ring: readonly Position[], box: Box): boolean {
  const [west, south, east, north] = box;
  const corners: Position[] = [
    [west, south],
    [east, south],
    [east, north],
    [west, north]
  ];
  if (ring.some((p) => inBox(p, box)) || corners.some((c) => inRing(c, ring))) {
    return true;
  }
  for (let i = 1; i < ring.length; i++) {
    for (let k = 0; k < 4; k++) {
      if (segmentsMeet(ring[i - 1], ring[i], corners[k], corners[(k + 1) % 4])) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether an outline reaches `bbox`. The area is grown by the outline's
 * simplification tolerance first, since a simplified outline can lie that
 * far inside the coverage it stands for.
 */
export function outlineMeets(outline: EncOutline, bbox: AreaBbox): boolean {
  const grown: AreaBbox = [
    bbox[0] - OUTLINE_TOLERANCE,
    bbox[1] - OUTLINE_TOLERANCE,
    bbox[2] + OUTLINE_TOLERANCE,
    bbox[3] + OUTLINE_TOLERANCE
  ];
  const polygons = outline.type === 'Polygon' ? [outline.coordinates] : outline.coordinates;
  return boxes(grown).some((box) => polygons.some(([ring]) => ringMeetsBox(ring, box)));
}

function unitMeets(unit: EncIndexUnitRead, bbox: AreaBbox): boolean {
  return bboxesMeet(unit.bbox, bbox) && outlineMeets(unit.outline, bbox);
}

/** A cell's extent: its box, and the outlines of the units that list it. */
export interface CellExtent {
  bbox: AreaBbox;
  outlines: EncOutline[];
}

function meets(extent: CellExtent, bbox: AreaBbox): boolean {
  return bboxesMeet(extent.bbox, bbox) && extent.outlines.some((o) => outlineMeets(o, bbox));
}

/** Each cell's extent as the ENC index gives it. */
export function cellExtents(lookup: Lookup): Map<string, CellExtent> {
  const out = new Map<string, CellExtent>();
  for (const unit of [...lookup.noaaUnits.values(), ...lookup.otherUnits.values()]) {
    for (const cell of unit.cells) {
      const kept = out.get(cell.name);
      out.set(cell.name, {
        bbox: union(kept?.bbox, unit.bbox),
        outlines: [...(kept?.outlines ?? []), unit.outline]
      });
    }
  }
  return out;
}

/** The units whose outline reaches `bbox`, NOAA's apart, as a chart set selects them. */
export function unitsIn(lookup: Lookup, bbox: AreaBbox): { noaa: string[]; other: string[] } {
  const pick = (units: Lookup['noaaUnits']): string[] =>
    [...units.values()].filter((u) => unitMeets(u, bbox)).map((u) => u.id);
  return { noaa: pick(lookup.noaaUnits), other: pick(lookup.otherUnits) };
}

/** Edition and update of a cell as one comparable number; -1 without a version. */
function rank(version: string | undefined): number {
  const v = parseCellVersion(version);
  return v ? v.edition * 100_000 + v.update : -1;
}

/**
 * The stored cells reaching `bbox`, one of each name: the newest edition and
 * update where versions say, else the first in collection order. Collections
 * in id order, cells in name order.
 */
export function cellsIn(
  collections: readonly EncCollection[],
  bbox: AreaBbox,
  extents: ReadonlyMap<string, CellExtent>
): EncAreaCell[] {
  const best = new Map<string, EncAreaCell>();
  const sorted = [...collections].sort((a, b) => a.id.localeCompare(b.id));
  for (const collection of sorted) {
    for (const cell of collection.cells) {
      const extent = extents.get(cell.name);
      const base = cell.files[0];
      if ((extent && !meets(extent, bbox)) || !base?.name.endsWith('.000')) {
        continue;
      }
      const found: EncAreaCell = {
        collection: collection.id,
        cell: cell.name,
        base: path.join(cell.dir, base.name),
        ...(cell.version === undefined ? {} : { version: cell.version }),
        ...(extent ? { bbox: extent.bbox } : {})
      };
      const kept = best.get(cell.name);
      if (!kept || rank(found.version) > rank(kept.version)) {
        best.set(cell.name, found);
      }
    }
  }
  return [...best.values()].sort((a, b) => a.cell.localeCompare(b.cell));
}
