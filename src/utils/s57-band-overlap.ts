/**
 * Where IHO bands overlap in zoom, only the most detailed band that covers a
 * spot is tiled there. Each band is tiled at its own zooms (s57-band.ts), and
 * adjacent bands share zooms: band 3 runs to z12, band 4 from z10, band 5
 * from z12. Without this, a tile at such a zoom holds both bands' depth
 * areas, land and marks on top of each other, with nothing to tell them
 * apart, so a plotter can draw a coarse chart's deeper water or land over
 * the finer chart's channel.
 *
 * A coarser cell's export is split into the zoom pieces where the set of
 * finer bands present stays the same, and in each piece its features are
 * cut away inside those bands' coverage (`M_COVR`): areas lose the covered
 * part, lines are cut where they enter it, points inside it are dropped.
 */

import fs from 'fs';
import path from 'path';
import { gunzipSync } from 'zlib';
import { difference, union, type Geom } from 'polyclip-ts';
import { BAND_MAX_ZOOM, bandZoomRange, detectEncBand } from './s57-band.js';
import { coverageByCell } from './s57-coverage.js';
import { scaminMinzoom } from './s57-scamin.js';
import { SCAMIN_ZOOM_KEY } from './vector-tile-shard.js';
import type { CoveragePolygon } from './chart-coverage.js';

type Position = [number, number];
type Box = [number, number, number, number];

/** A zoom range of one band, and the finer bands tiled at every zoom of it. */
export interface BandPiece {
  minzoom: number;
  maxzoom: number;
  finer: number[];
}

/**
 * The zoom pieces of `band` within the user's zooms: consecutive zooms at
 * which the same finer bands of `covered` (the bands with coverage in the
 * bundle) are tiled. A band is finer when its native scales reach deeper.
 */
export function bandPieces(
  band: number,
  userMinzoom: number,
  userMaxzoom: number,
  covered: Iterable<number>
): BandPiece[] {
  const own = bandZoomRange(band, userMinzoom, userMaxzoom);
  const ceiling = BAND_MAX_ZOOM[band] ?? -Infinity;
  const finer = [...new Set(covered)]
    .filter((b) => (BAND_MAX_ZOOM[b] ?? -Infinity) > ceiling)
    .sort((a, b) => a - b)
    .map((b) => ({ band: b, ...bandZoomRange(b, userMinzoom, userMaxzoom) }));
  const pieces: BandPiece[] = [];
  for (let z = own.minzoom; z <= own.maxzoom; z++) {
    const here = finer.filter((f) => f.minzoom <= z && z <= f.maxzoom).map((f) => f.band);
    const last = pieces.at(-1);
    if (last && last.finer.join(',') === here.join(',')) {
      last.maxzoom = z;
    } else {
      pieces.push({ minzoom: z, maxzoom: z, finer: here });
    }
  }
  return pieces;
}

export function unionPolygons(polygons: CoveragePolygon[]): CoveragePolygon[] {
  if (polygons.length < 2) {
    return polygons;
  }
  try {
    const [first, ...rest] = polygons;
    return union(first, ...(rest as Geom[]));
  } catch {
    return polygons;
  }
}

const DEG = Math.PI / 180;
const MAX_MERCATOR_LAT = 85.0511287798066;

/**
 * Latitude to Web Mercator's y, in degrees. Clipping works on these: the
 * tiler draws every edge straight in Web Mercator, so a cut made there runs
 * where the finer band's tiles draw its coverage edge.
 */
function toMercator(p: Position): Position {
  const lat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, p[1]));
  return [p[0], Math.log(Math.tan(Math.PI / 4 + (lat * DEG) / 2)) / DEG];
}

function fromMercator(p: Position): Position {
  return [p[0], (2 * Math.atan(Math.exp(p[1] * DEG)) - Math.PI / 2) / DEG];
}

function mapPositions(coordinates: unknown, f: (p: Position) => Position): unknown {
  if (!Array.isArray(coordinates)) {
    return coordinates;
  }
  if (typeof coordinates[0] === 'number') {
    return f(coordinates as Position);
  }
  return coordinates.map((c) => mapPositions(c, f));
}

function projectPolygons(polygons: CoveragePolygon[]): CoveragePolygon[] {
  return polygons.map((p) => mapPositions(p, toMercator) as CoveragePolygon);
}

/**
 * The covered area of several bands, in Web Mercator, indexed for clipping.
 * Unions are taken in Web Mercator too: the vertices a union adds where edges
 * cross then lie where the tiler draws those edges crossing.
 */
export class Cover {
  readonly polygons: CoveragePolygon[];
  readonly boxes: Box[];
  readonly box: Box;

  /** `polygons` already in Web Mercator. */
  constructor(polygons: CoveragePolygon[]) {
    this.polygons = polygons.filter((p) => p.length > 0 && p[0].length >= 4);
    this.boxes = this.polygons.map((p) => ringsBox(p));
    this.box = this.boxes.reduce<Box>(
      (all, b) => [
        Math.min(all[0], b[0]),
        Math.min(all[1], b[1]),
        Math.max(all[2], b[2]),
        Math.max(all[3], b[3])
      ],
      [Infinity, Infinity, -Infinity, -Infinity]
    );
  }

  /**
   * Overlapping polygons cut a feature just as their union does; the union
   * only makes the cover smaller and faster to test, so a union that fails
   * keeps the polygons as they are.
   */
  static fromLonLat(polygons: CoveragePolygon[]): Cover {
    return new Cover(unionPolygons(projectPolygons(polygons)));
  }

  contains(p: Position): boolean {
    for (let i = 0; i < this.polygons.length; i++) {
      const b = this.boxes[i];
      if (p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3]) {
        if (inPolygon(p, this.polygons[i])) {
          return true;
        }
      }
    }
    return false;
  }

  /** The indexes of the polygons whose box meets `box`. */
  near(box: Box): number[] {
    const found: number[] = [];
    for (let i = 0; i < this.boxes.length; i++) {
      if (boxesMeet(this.boxes[i], box)) {
        found.push(i);
      }
    }
    return found;
  }
}

function boxesMeet(a: Box, b: Box): boolean {
  return a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
}

function ringsBox(rings: readonly (readonly Position[])[]): Box {
  const box: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const ring of rings) {
    for (const [x, y] of ring) {
      box[0] = Math.min(box[0], x);
      box[1] = Math.min(box[1], y);
      box[2] = Math.max(box[2], x);
      box[3] = Math.max(box[3], y);
    }
  }
  return box;
}

/** Even-odd over every ring, so holes count as outside. */
function inPolygon(p: Position, rings: CoveragePolygon): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) {
        inside = !inside;
      }
    }
  }
  return inside;
}

/** Where along a→b (0..1, exclusive) it crosses c→d. */
function crossing(a: Position, b: Position, c: Position, d: Position): number | null {
  const rx = b[0] - a[0];
  const ry = b[1] - a[1];
  const sx = d[0] - c[0];
  const sy = d[1] - c[1];
  const denominator = rx * sy - ry * sx;
  if (denominator === 0) {
    return null;
  }
  const qx = c[0] - a[0];
  const qy = c[1] - a[1];
  const t = (qx * sy - qy * sx) / denominator;
  const u = (qx * ry - qy * rx) / denominator;
  return t > 0 && t < 1 && u >= 0 && u <= 1 ? t : null;
}

function lerp(a: Position, b: Position, t: number): Position {
  if (t === 0) {
    return a;
  }
  if (t === 1) {
    return b;
  }
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/** The parts of `line`, in Web Mercator, outside `cover`; null when it is all outside. */
function clipLine(line: readonly Position[], cover: Cover): Position[][] | null {
  const out: Position[][] = [];
  let cut = false;
  let current: Position[] | null = null;
  for (let i = 0; i + 1 < line.length; i++) {
    const a = line[i];
    const b = line[i + 1];
    const cuts = [0, 1];
    for (const index of cover.near(ringsBox([[a, b]]))) {
      for (const ring of cover.polygons[index]) {
        for (let k = 0; k + 1 < ring.length; k++) {
          const t = crossing(a, b, ring[k], ring[k + 1]);
          if (t !== null) {
            cuts.push(t);
            cut = true;
          }
        }
      }
    }
    cuts.sort((x, y) => x - y);
    for (let k = 0; k + 1 < cuts.length; k++) {
      if (cuts[k + 1] === cuts[k]) {
        continue;
      }
      const outside = !cover.contains(lerp(a, b, (cuts[k] + cuts[k + 1]) / 2));
      if (outside) {
        current ??= [lerp(a, b, cuts[k])];
        current.push(lerp(a, b, cuts[k + 1]));
      } else {
        cut = true;
        if (current) {
          out.push(current);
          current = null;
        }
      }
    }
  }
  if (current) {
    out.push(current);
  }
  return cut ? out : null;
}

interface Geometry {
  type: string;
  coordinates?: unknown;
}

function geometryBox(geometry: Geometry): Box | null {
  const box: Box = [Infinity, Infinity, -Infinity, -Infinity];
  const walk = (c: unknown): void => {
    if (!Array.isArray(c)) {
      return;
    }
    if (typeof c[0] === 'number' && typeof c[1] === 'number') {
      box[0] = Math.min(box[0], c[0]);
      box[1] = Math.min(box[1], c[1]);
      box[2] = Math.max(box[2], c[0]);
      box[3] = Math.max(box[3], c[1]);
      return;
    }
    for (const item of c) {
      walk(item);
    }
  };
  walk(geometry.coordinates);
  return box[0] <= box[2] ? box : null;
}

function multi(type: string, parts: unknown[]): Geometry | null {
  if (parts.length === 0) {
    return null;
  }
  return parts.length === 1
    ? { type, coordinates: parts[0] }
    : { type: `Multi${type}`, coordinates: parts };
}

/**
 * `geometry` without the part inside `cover`; null when nothing is left.
 * A geometry the clipper cannot handle stays whole: a duplicate is better
 * than a hole.
 */
export function clipGeometry(geometry: Geometry, cover: Cover): Geometry | null {
  const projected: Geometry = {
    type: geometry.type,
    coordinates: mapPositions(geometry.coordinates, toMercator)
  };
  const box = geometryBox(projected);
  if (!box || !boxesMeet(box, cover.box)) {
    return geometry;
  }
  const back = (g: Geometry | null): Geometry | null =>
    g && { type: g.type, coordinates: mapPositions(g.coordinates, fromMercator) };
  const outside = (p: Position): boolean => !cover.contains(toMercator(p));
  switch (geometry.type) {
    case 'Point':
      return outside(geometry.coordinates as Position) ? geometry : null;
    case 'MultiPoint': {
      const points = geometry.coordinates as Position[];
      const left = points.filter(outside);
      return left.length === points.length ? geometry : multi('Point', left);
    }
    case 'LineString':
    case 'MultiLineString': {
      const lines =
        geometry.type === 'LineString'
          ? [projected.coordinates as Position[]]
          : (projected.coordinates as Position[][]);
      const clipped = lines.map((l) => clipLine(l, cover));
      if (clipped.every((c) => c === null)) {
        return geometry;
      }
      return back(
        multi(
          'LineString',
          clipped.flatMap((c, k) => c ?? [lines[k]])
        )
      );
    }
    case 'Polygon':
    case 'MultiPolygon': {
      const near = cover.near(box);
      if (near.length === 0) {
        return geometry;
      }
      try {
        const left = difference(
          projected.coordinates as Geom,
          ...near.map((i) => cover.polygons[i] as Geom)
        );
        return back(multi('Polygon', left));
      } catch {
        return geometry;
      }
    }
    default:
      return geometry;
  }
}

/** A coarser cell's export split into zoom pieces, each written to `out`. */
export interface BandClipTask {
  file: string;
  /** The band's own top zoom, which a feature's SCAMIN zoom is capped at. */
  bandMaxzoom: number;
  pieces: { minzoom: number; maxzoom: number; covers: string[]; out: string }[];
}

interface ExportFeature {
  type?: string;
  id?: unknown;
  properties?: Record<string, unknown> | null;
  geometry?: Geometry | null;
}

/**
 * The features of a GDAL export, or null when it cannot be read: a cell
 * whose export failed part-way may leave a broken file, which the tiler skips.
 */
function readExport(file: string): ExportFeature[] | null {
  try {
    const bytes = fs.readFileSync(file);
    const text = (file.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('utf8');
    return (JSON.parse(text) as { features?: ExportFeature[] }).features ?? [];
  } catch {
    return null;
  }
}

const coverCache = new Map<string, Cover>();

function readCover(files: readonly string[]): Cover {
  const key = [...files].sort().join('\n');
  let cover = coverCache.get(key);
  if (!cover) {
    const polygons = files.flatMap(
      (f) => JSON.parse(fs.readFileSync(f, 'utf8')) as CoveragePolygon[]
    );
    cover = new Cover(unionPolygons(polygons));
    coverCache.set(key, cover);
  }
  return cover;
}

/**
 * Write each piece of `task.file`: its features, cut away inside the
 * piece's covers. A feature whose SCAMIN keeps it out of a piece's zooms is
 * left out of that piece, so it still appears from the same zoom. Returns
 * the number of features written to each piece, or null when the export
 * cannot be read.
 */
export function clipExportFile(task: BandClipTask): number[] | null {
  const features = readExport(task.file);
  if (!features) {
    return null;
  }
  const scamins = features.map((f) => {
    const z = scaminMinzoom(f);
    return z === null ? null : Math.min(task.bandMaxzoom, z);
  });
  return task.pieces.map((piece) => {
    const cover = piece.covers.length > 0 ? readCover(piece.covers) : null;
    fs.mkdirSync(path.dirname(piece.out), { recursive: true });
    const handle = fs.openSync(piece.out, 'w');
    let written = 0;
    try {
      fs.writeSync(handle, '{"type":"FeatureCollection","features":[\n');
      features.forEach((feature, i) => {
        const scamin = scamins[i];
        if (scamin !== null && scamin > piece.maxzoom) {
          return;
        }
        const whole = feature.geometry ?? null;
        const geometry = whole && cover ? clipGeometry(whole, cover) : whole;
        if (whole && !geometry) {
          return;
        }
        // What is left of a feature may lie nearer the equator than the
        // whole, which would start it at a later zoom.
        const properties =
          geometry !== whole && scamin !== null
            ? { ...feature.properties, [SCAMIN_ZOOM_KEY]: scamin }
            : feature.properties;
        fs.writeSync(
          handle,
          `${written > 0 ? ',\n' : ''}${JSON.stringify({ ...feature, properties, geometry })}`
        );
        written++;
      });
      fs.writeSync(handle, '\n]}\n');
    } finally {
      fs.closeSync(handle);
    }
    return written;
  });
}

/**
 * Write the coverage of each band among the cells exported to `exportDir`
 * into `outDir` as `cover-<band>.json`, the union of its cells' `M_COVR`.
 * Returns the bands written.
 */
export function writeBandCovers(exportDir: string, outDir: string): number[] {
  const byBand = new Map<number, CoveragePolygon[]>();
  for (const { cell, polygons } of coverageByCell(exportDir)) {
    const band = cell !== null ? detectEncBand(cell) : null;
    if (band === null) {
      continue;
    }
    const list = byBand.get(band) ?? [];
    list.push(...polygons);
    byBand.set(band, list);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const bands: number[] = [];
  for (const [band, polygons] of byBand) {
    if (polygons.length === 0) {
      continue;
    }
    writeCoverFile(bandCoverFile(outDir, band), polygons);
    bands.push(band);
  }
  return bands.sort((a, b) => a - b);
}

/** Covers are kept on disk in Web Mercator, as `Cover` works on them. */
export function writeCoverFile(file: string, polygons: CoveragePolygon[]): void {
  fs.writeFileSync(file, JSON.stringify(unionPolygons(projectPolygons(polygons))));
}

export function bandCoverFile(dir: string, band: number): string {
  return path.join(dir, `cover-${String(band)}.json`);
}
