/**
 * Pre-downloading an area of a chart kept offline, so it works with no
 * internet before a plotter has ever shown it: pick the area, pick the zoom
 * levels, and every tile in between is fetched and kept.
 */

import { randomUUID } from 'crypto';
import type {
  AreaDownloadLimits,
  EnsureOutcome,
  OnlineTileProxy,
  OnlineTileSource,
  OnlineTileStore,
  TileBlock
} from './online-tile-cache.js';
import { formatBytes } from './format-bytes.js';
import { ringTiles, type AreaRing, type TileRange } from './area-polygon.js';

/** [west, south, east, north] in degrees; west > east crosses the antimeridian. */
export type AreaBbox = [number, number, number, number];

/**
 * The most tiles one download may ask for. The free space bounds what fits;
 * this keeps one click from asking a provider for so much that it locks the boat out.
 */
export const MAX_AREA_TILES = 250_000;
/**
 * Left free on the disk, which the Signal K server runs on as well: a share of
 * the disk, so a small SD card that is nearly full still takes a small area.
 */
const RESERVE_SHARE = 0.05;
export const MIN_AREA_RESERVE_BYTES = 256 * 1024 ** 2;
export const MAX_AREA_RESERVE_BYTES = 2 * 1024 ** 3;

/** What an area download leaves free on a disk of `diskBytes`; the most when its size is unknown. */
export function areaReserveBytes(diskBytes: number | null): number {
  if (diskBytes === null) {
    return MAX_AREA_RESERVE_BYTES;
  }
  return Math.min(
    MAX_AREA_RESERVE_BYTES,
    Math.max(MIN_AREA_RESERVE_BYTES, diskBytes * RESERVE_SHARE)
  );
}
/** What a tile is taken to need until enough of the chart's own are kept to tell. */
const ASSUMED_TILE_BYTES = 50 * 1024;
const TILES_TO_TELL = 50;
/** Downloaded tiles between two looks at the free space. */
const SPACE_CHECK_EVERY = 200;
const CONCURRENCY = 4;
/** Consecutive failures after which the provider is taken to be unreachable. */
const GIVE_UP_AFTER = 25;
const KEEP_FINISHED = 20;
const MAX_LAT = 85.0511287798066;

function lonToX(lon: number, z: number): number {
  const n = 2 ** z;
  return Math.min(n - 1, Math.max(0, Math.floor(((lon + 180) / 360) * n)));
}

function latToY(lat: number, z: number): number {
  const n = 2 ** z;
  const clamped = (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(clamped) + 1 / Math.cos(clamped)) / Math.PI) / 2) * n
  );
  return Math.min(n - 1, Math.max(0, y));
}

/** Tile column ranges for an area, split in two where it crosses the antimeridian. */
function columnRanges([west, , east]: AreaBbox, z: number): [number, number][] {
  if (west <= east) {
    return [[lonToX(west, z), lonToX(east, z)]];
  }
  const from = lonToX(west, z);
  const to = lonToX(east, z);
  // At low zoom both halves can land in the same columns.
  if (to >= from) {
    return [[0, 2 ** z - 1]];
  }
  return [
    [from, 2 ** z - 1],
    [0, to]
  ];
}

function rowRange([, south, , north]: AreaBbox, z: number): [number, number] {
  return [latToY(north, z), latToY(south, z)];
}

/** A box, or a ring that `ringProblem` has no objection to. */
export type Area = AreaBbox | AreaRing;

function isBbox(area: Area): area is AreaBbox {
  return typeof area[0] === 'number';
}

/** An area's tiles of one zoom level as blocks: one or two for a box, some per row for a ring. */
function* tileRanges(area: Area, z: number): Generator<TileRange> {
  if (isBbox(area)) {
    for (const columns of columnRanges(area, z)) {
      yield { columns, rows: rowRange(area, z) };
    }
  } else {
    yield* ringTiles(area, z);
  }
}

/**
 * How many tiles an area touches over a zoom range. Counting stops above
 * `enough`: a large ring has millions of rows at a high zoom.
 */
export function countAreaTiles(
  area: Area,
  minzoom: number,
  maxzoom: number,
  enough = Infinity
): number {
  let total = 0;
  for (let z = minzoom; z <= maxzoom; z++) {
    for (const { columns, rows } of tileRanges(area, z)) {
      total += (columns[1] - columns[0] + 1) * (rows[1] - rows[0] + 1);
      if (total > enough) {
        return total;
      }
    }
  }
  return total;
}

/** The most cells a coverage answer holds; a larger view is counted in coarser cells. */
export const MAX_COVERAGE_CELLS = 4096;

/** `[x, y, pinned, browsed]` of one cell, in XYZ at the coverage's `cellZoom`. */
export type CoverageCell = [number, number, number, number];

export interface KeptCoverage {
  zoom: number;
  /** The zoom the cells are tiles of; each holds `4^(zoom - cellZoom)` tiles of `zoom`. */
  cellZoom: number;
  cells: CoverageCell[];
}

function cellCount(ranges: [number, number][], rows: [number, number], shift: number): number {
  const span = ([from, to]: [number, number]): number => (to >> shift) - (from >> shift) + 1;
  return ranges.reduce((sum, range) => sum + span(range), 0) * span(rows);
}

/** Which tiles of one zoom level are kept within an area, in at most MAX_COVERAGE_CELLS cells. */
export function keptCoverage(
  store: OnlineTileStore,
  catalogId: string,
  bbox: AreaBbox,
  zoom: number
): KeptCoverage {
  const ranges = columnRanges(bbox, zoom);
  const rows = rowRange(bbox, zoom);
  let shift = 0;
  while (shift < zoom && cellCount(ranges, rows, shift) > MAX_COVERAGE_CELLS) {
    shift++;
  }
  // At coarse cells both halves of an antimeridian area can reach one cell.
  const cells = new Map<string, CoverageCell>();
  for (const range of ranges) {
    for (const { x, y, pinned, browsed } of store.keptCells(catalogId, zoom, range, rows, shift)) {
      const key = `${String(x)}/${String(y)}`;
      const cell = cells.get(key);
      if (cell) {
        cell[2] += pinned;
        cell[3] += browsed;
      } else {
        cells.set(key, [x, y, pinned, browsed]);
      }
    }
  }
  return { zoom, cellZoom: zoom - shift, cells: [...cells.values()] };
}

/** An area's tiles as blocks of the kept tile files, one or two per zoom level. */
export function areaBlocks(bbox: AreaBbox, minzoom: number, maxzoom: number): TileBlock[] {
  const blocks: TileBlock[] = [];
  for (let zoom = minzoom; zoom <= maxzoom; zoom++) {
    const last = 2 ** zoom - 1;
    const [top, bottom] = rowRange(bbox, zoom);
    for (const columns of columnRanges(bbox, zoom)) {
      blocks.push({ zoom, columns, rows: [last - bottom, last - top] });
    }
  }
  return blocks;
}

/** Every tile of an area, lowest zoom first, so a cut-short download still covers the overview. */
export function* areaTiles(
  area: Area,
  minzoom: number,
  maxzoom: number
): Generator<[number, number, number]> {
  for (let z = minzoom; z <= maxzoom; z++) {
    for (const { columns, rows } of tileRanges(area, z)) {
      for (let x = columns[0]; x <= columns[1]; x++) {
        for (let y = rows[0]; y <= rows[1]; y++) {
          yield [z, x, y];
        }
      }
    }
  }
}

/**
 * A ring's tiles as blocks of the kept tile files, each a run of rows in one
 * column: a block of one row and many columns would search whole columns, once
 * for every row of the ring.
 */
function* ringBlocks(ring: AreaRing, minzoom: number, maxzoom: number): Generator<TileBlock> {
  for (let zoom = minzoom; zoom <= maxzoom; zoom++) {
    const last = 2 ** zoom - 1;
    const block = (column: number, [top, bottom]: [number, number]): TileBlock => ({
      zoom,
      columns: [column, column],
      rows: [last - bottom, last - top]
    });
    const runs = new Map<number, [number, number]>();
    for (const {
      columns: [from, to],
      rows: [row]
    } of ringTiles(ring, zoom)) {
      for (let column = from; column <= to; column++) {
        const run = runs.get(column);
        if (run?.[1] === row - 1) {
          run[1] = row;
          continue;
        }
        if (run) {
          yield block(column, run);
        }
        runs.set(column, [row, row]);
      }
    }
    for (const [column, run] of runs) {
      yield block(column, run);
    }
  }
}

/** How many tiles of an area are kept already, so downloading it again needs no space for them. */
export function countKeptAreaTiles(
  store: OnlineTileStore,
  catalogId: string,
  area: Area,
  minzoom: number,
  maxzoom: number
): number {
  const blocks = isBbox(area)
    ? areaBlocks(area, minzoom, maxzoom)
    : ringBlocks(area, minzoom, maxzoom);
  return store.countKept(catalogId, blocks);
}

/** The space a chart's tile takes, from the ones kept already. */
export function expectedTileBytes({ tiles, bytes }: { tiles: number; bytes: number }): number {
  return tiles >= TILES_TO_TELL ? bytes / tiles : ASSUMED_TILE_BYTES;
}

/** The disk kept tiles land on. */
export interface AreaDisk {
  store: OnlineTileStore;
  /** Null when the free space cannot be told; nothing is refused for it then. */
  freeBytes: () => number | null;
  /** The size of the disk; none or null leaves the most free. */
  sizeBytes?: () => number | null;
}

export type AreaDownloadStatus = 'running' | 'completed' | 'cancelled' | 'failed';

export interface AreaDownloadJob {
  id: string;
  chartId: string;
  catalogId: string;
  bbox: AreaBbox;
  /** The area itself when it was drawn; `bbox` is the box around it. */
  polygon?: AreaRing;
  minzoom: number;
  maxzoom: number;
  status: AreaDownloadStatus;
  total: number;
  /** Tiles dealt with so far: fetched, already kept, failed or not offered. */
  done: number;
  fetched: number;
  failed: number;
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

export interface AreaDownloadRequest {
  chartId: string;
  catalogId: string;
  source: OnlineTileSource;
  bbox: AreaBbox;
  /** Only the tiles this touches, not all of `bbox`. */
  polygon?: AreaRing;
  minzoom: number;
  maxzoom: number;
  /** What the chart's provider allows; none means the plugin's own limits. */
  limits?: AreaDownloadLimits;
}

export class AreaDownloadError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
  }
}

/** Runs area downloads, one at a time per chart, a few tiles at a time. */
export class AreaDownloader {
  private readonly jobs = new Map<string, AreaDownloadJob>();
  private readonly cancelled = new Set<string>();
  private readonly runs = new Map<string, Promise<void>>();

  constructor(
    private readonly proxy: OnlineTileProxy,
    private readonly concurrency = CONCURRENCY,
    private readonly disk?: AreaDisk
  ) {}

  start(req: AreaDownloadRequest): AreaDownloadJob {
    if (req.minzoom > req.maxzoom) {
      throw new AreaDownloadError('The lowest zoom level is above the highest');
    }
    const maxTiles = Math.min(MAX_AREA_TILES, req.limits?.maxTiles ?? MAX_AREA_TILES);
    const total = req.polygon
      ? countAreaTiles(req.polygon, req.minzoom, req.maxzoom, maxTiles)
      : countAreaTiles(req.bbox, req.minzoom, req.maxzoom);
    if (total > maxTiles) {
      const size = req.polygon ? 'too many' : total.toLocaleString('en-US');
      throw new AreaDownloadError(
        `That is ${size} tiles; choose a smaller area or a lower zoom level (at most ${maxTiles.toLocaleString('en-US')}).`
      );
    }
    // A paced provider is paced per catalog entry, however many charts use it.
    const paced = req.limits?.requestsPerSecond !== undefined;
    if (
      this.list().some(
        (j) =>
          j.status === 'running' &&
          (j.chartId === req.chartId || (paced && j.catalogId === req.catalogId))
      )
    ) {
      throw new AreaDownloadError('An area of this chart is already downloading');
    }
    this.checkSpace(req, total);
    const job: AreaDownloadJob = {
      id: randomUUID(),
      chartId: req.chartId,
      catalogId: req.catalogId,
      bbox: req.bbox,
      ...(req.polygon ? { polygon: req.polygon } : {}),
      minzoom: req.minzoom,
      maxzoom: req.maxzoom,
      status: 'running',
      total,
      done: 0,
      fetched: 0,
      failed: 0,
      startedAt: new Date().toISOString()
    };
    this.jobs.set(job.id, job);
    this.prune();
    const run = this.run(job, req.source, req.limits?.requestsPerSecond).finally(() =>
      this.runs.delete(job.id)
    );
    this.runs.set(job.id, run);
    return job;
  }

  private checkSpace(
    { catalogId, bbox, polygon, minzoom, maxzoom }: AreaDownloadRequest,
    total: number
  ): void {
    const free = this.disk?.freeBytes() ?? null;
    if (!this.disk || free === null) {
      return;
    }
    const { store } = this.disk;
    const reserve = this.reserveBytes();
    const read = () => ({
      kept: countKeptAreaTiles(store, catalogId, polygon ?? bbox, minzoom, maxzoom),
      stats: store.stats(catalogId)
    });
    let cache: ReturnType<typeof read>;
    try {
      cache = read();
    } catch {
      // A damaged file is moved aside as it is read, so a second read sees its
      // replacement. One that still cannot be read counts as empty, which only
      // makes the estimate larger.
      try {
        cache = read();
      } catch {
        cache = { kept: 0, stats: { tiles: 0, bytes: 0 } };
      }
    }
    const missing = total - cache.kept;
    const needed = missing * expectedTileBytes(cache.stats);
    if (missing > 0 && free - needed < reserve) {
      throw new AreaDownloadError(
        `This area needs about ${formatBytes(needed)}, but the server's disk has ${formatBytes(free)} free and ${formatBytes(reserve)} of that is kept for the server; choose a smaller area or a lower zoom level, or free some space.`,
        507
      );
    }
  }

  /** The estimate can be off and other downloads fill the disk too, so a running one keeps looking. */
  private diskIsFull(): boolean {
    const free = this.disk?.freeBytes() ?? null;
    return free !== null && free < this.reserveBytes();
  }

  private reserveBytes(): number {
    return areaReserveBytes(this.disk?.sizeBytes?.() ?? null);
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (job?.status !== 'running') {
      return false;
    }
    this.cancelled.add(id);
    return true;
  }

  cancelAll(): void {
    for (const job of this.jobs.values()) {
      this.cancel(job.id);
    }
  }

  /** Cancel a chart's running downloads and wait until their last tile is written. */
  async stop(catalogId: string): Promise<void> {
    const running = this.list().filter((j) => j.catalogId === catalogId && j.status === 'running');
    for (const job of running) {
      this.cancel(job.id);
    }
    await Promise.all(
      running.flatMap((j) => {
        const run = this.runs.get(j.id);
        return run ? [run] : [];
      })
    );
  }

  get(id: string): AreaDownloadJob | undefined {
    return this.jobs.get(id);
  }

  list(): AreaDownloadJob[] {
    return [...this.jobs.values()];
  }

  private async run(
    job: AreaDownloadJob,
    source: OnlineTileSource,
    requestsPerSecond: number | undefined
  ): Promise<void> {
    const tiles = areaTiles(job.polygon ?? job.bbox, job.minzoom, job.maxzoom);
    let consecutiveFailures = 0;
    // The job stays 'running' until every worker has returned, so nothing
    // (deleting the kept tiles, say) treats it as over while tiles are still
    // being written.
    let gaveUp = false;
    let lastAsked = false;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (this.cancelled.has(job.id) || gaveUp) {
          return;
        }
        const next = tiles.next();
        if (next.done) {
          return;
        }
        // A kept tile cost the provider nothing, so only a request waits.
        if (requestsPerSecond !== undefined && lastAsked) {
          await this.pause(job.id, 1000 / requestsPerSecond);
          if (this.cancelled.has(job.id)) {
            return;
          }
        }
        const [z, x, y] = next.value;
        let outcome: EnsureOutcome;
        try {
          outcome = await this.proxy.ensureTile(job.catalogId, source, z, x, y);
        } catch {
          outcome = 'failed';
        }
        job.done++;
        lastAsked = outcome !== 'kept';
        if (outcome === 'failed') {
          job.failed++;
          consecutiveFailures++;
          if (consecutiveFailures >= GIVE_UP_AFTER) {
            gaveUp = true;
            job.error =
              'The chart provider stopped answering: check the internet connection, or pick a lower highest zoom if the chart has no tiles that close';
          }
        } else {
          consecutiveFailures = 0;
          if (outcome === 'fetched') {
            job.fetched++;
            if (job.fetched % SPACE_CHECK_EVERY === 0 && this.diskIsFull()) {
              gaveUp = true;
              job.error = `Stopped with less than ${formatBytes(this.reserveBytes())} free on the server's disk; the tiles downloaded so far are kept`;
            }
          }
        }
      }
    };
    // A provider that sets a pace gets one request at a time, so the pace holds.
    const workers = requestsPerSecond === undefined ? this.concurrency : 1;
    await Promise.all(Array.from({ length: workers }, () => worker()));
    if (gaveUp) {
      job.status = 'failed';
    } else {
      job.status = this.cancelled.has(job.id) ? 'cancelled' : 'completed';
    }
    this.cancelled.delete(job.id);
    job.finishedAt = new Date().toISOString();
  }

  /** Wait, but no longer than it takes to notice the job was cancelled. */
  private async pause(id: string, ms: number): Promise<void> {
    const until = Date.now() + ms;
    while (!this.cancelled.has(id) && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, until - Date.now())));
    }
  }

  private prune(): void {
    const finished = this.list().filter((j) => j.status !== 'running');
    for (const job of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) {
      this.jobs.delete(job.id);
    }
  }
}
