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

/** The covered area of several bands, indexed for clipping. */
export class Cover {
  readonly polygons: CoveragePolygon[];
  readonly boxes: Box[];
  readonly box: Box;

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

  /** The union of `polygons`, or the polygons as they are when the union fails. */
  static union(polygons: CoveragePolygon[]): Cover {
    if (polygons.length < 2) {
      return new Cover(polygons);
    }
    try {
      const [first, ...rest] = polygons;
      return new Cover(union(first, ...(rest as Geom[])));
    } catch {
      return new Cover(polygons);
    }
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

/** The parts of `line` outside `cover`. */
export function clipLine(line: readonly Position[], cover: Cover): Position[][] {
  const out: Position[][] = [];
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
      } else if (current) {
        out.push(current);
        current = null;
      }
    }
  }
  if (current) {
    out.push(current);
  }
  return out;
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
  const box = geometryBox(geometry);
  if (!box || !boxesMeet(box, cover.box)) {
    return geometry;
  }
  switch (geometry.type) {
    case 'Point':
      return cover.contains(geometry.coordinates as Position) ? null : geometry;
    case 'MultiPoint':
      return multi(
        'Point',
        (geometry.coordinates as Position[]).filter((p) => !cover.contains(p))
      );
    case 'LineString':
      return multi('LineString', clipLine(geometry.coordinates as Position[], cover));
    case 'MultiLineString':
      return multi(
        'LineString',
        (geometry.coordinates as Position[][]).flatMap((l) => clipLine(l, cover))
      );
    case 'Polygon':
    case 'MultiPolygon': {
      const near = cover.near(box);
      if (near.length === 0) {
        return geometry;
      }
      try {
        const left = difference(
          geometry.coordinates as Geom,
          ...near.map((i) => cover.polygons[i] as Geom)
        );
        return multi('Polygon', left);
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

const coverCache = new Map<string, Cover>();

function readCover(files: readonly string[]): Cover {
  const key = [...files].sort().join('\n');
  let cover = coverCache.get(key);
  if (!cover) {
    const polygons = files.flatMap(
      (f) => JSON.parse(fs.readFileSync(f, 'utf8')) as CoveragePolygon[]
    );
    cover = files.length > 1 ? Cover.union(polygons) : new Cover(polygons);
    coverCache.set(key, cover);
  }
  return cover;
}

/**
 * Write each piece of `task.file`: its features, cut away inside the
 * piece's covers. A feature whose SCAMIN keeps it out of a piece's zooms is
 * left out of that piece, so it still appears from the same zoom. Returns
 * the number of features written to each piece.
 */
export function clipExportFile(task: BandClipTask): number[] {
  const bytes = fs.readFileSync(task.file);
  const text = (task.file.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('utf8');
  const features = (JSON.parse(text) as { features?: ExportFeature[] }).features ?? [];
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
        let geometry = feature.geometry ?? null;
        if (geometry && cover) {
          geometry = clipGeometry(geometry, cover);
          if (!geometry) {
            return;
          }
        }
        fs.writeSync(
          handle,
          `${written > 0 ? ',\n' : ''}${JSON.stringify({ ...feature, geometry })}`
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
    fs.writeFileSync(bandCoverFile(outDir, band), JSON.stringify(Cover.union(polygons).polygons));
    bands.push(band);
  }
  return bands.sort((a, b) => a - b);
}

export function bandCoverFile(dir: string, band: number): string {
  return path.join(dir, `cover-${String(band)}.json`);
}
