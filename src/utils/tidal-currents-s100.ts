/**
 * Current (S-111) and water level (S-104) forecasts around the vessel from the
 * signalk-tidal-currents plugin, as an exchange set in the chart folder.
 *
 * That plugin offers its in-process S-100 handle as the PropertyValue
 * `tidalCurrentsS100` (its docs/s100-openapi.json is the contract). While it
 * runs, the files its `coverage()` lists for a box around the vessel are asked
 * for, one per group (S-111: grid or stations, each depth; S-104: the one
 * vertical datum chosen), and placed with a CATALOG.XML in one folder, which
 * the chart loader serves as the charts `<folder>-s111` and `<folder>-s104`.
 * A file is asked for again on every round, and on every change event of the
 * plugin, with its ETag, so one that did not change costs nothing. The box
 * moves only once the vessel leaves its middle, so the files keep their names
 * while she stays put.
 */

import fs from 'node:fs';
import path from 'node:path';
import { exchangeCatalog, type CatalogDataset } from './open-data/surfaces.js';
import type { VesselPosition } from './vessel-position.js';

export const TIDAL_CURRENTS_PROPERTY = 'tidalCurrentsS100';
export const TIDAL_CURRENTS_FOLDER = 'tidal-currents';
export const DEFAULT_RADIUS_NM = 100;
/** Marks a folder this feed wrote; it writes into no other folder but an empty one. */
export const OWNER_MARKER = '.charts-provider-tidal-currents';
/** How often the files are asked for again. */
export const ROUND_MS = 10 * 60 * 1000;
/** The box moves once the vessel is farther than this share of the radius from its middle. */
const RECENTRE_SHARE = 1 / 3;
const NM_PER_DEGREE = 60;
const MAX_LATITUDE = 85;
const CATALOG = 'CATALOG.XML';
export type ForecastProduct = 'S-111' | 'S-104';
/** S-1xx datasets are named 1xx, a four-character producer code, then free text. */
const DATASET_NAME = /^1(?:11|04)[A-Z0-9]{4}[A-Z0-9_-]*\.h5$/i;
const PARTIAL_NAME = /^\.(.+)\.tmp$/;
const PRODUCER = 'TCSK';
const SOURCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.h5$/;
/** Chart datums first: a level above MSL drawn over a chart on LAT shows water that is not there. */
const DATUM_ORDER = [23, 12];

/** The plugin's file name as a dataset name of `product`, which exchange sets require. */
export function datasetName(fileName: string, product: ForecastProduct = 'S-111'): string {
  const code = product.slice(2);
  if (DATASET_NAME.test(fileName) && fileName.startsWith(code)) {
    return fileName;
  }
  const stem = fileName
    .replace(/\.h5$/i, '')
    .replace(new RegExp(`^S${code}_`, 'i'), '')
    .replace(/[^A-Za-z0-9_-]/g, '-');
  return `${code}${PRODUCER}_${stem}.h5`;
}

export interface Bbox {
  west: number;
  south: number;
  east: number;
  north: number;
}

interface Depth {
  depth: number;
}

interface CoverageFile {
  product: string;
  layout: 'grid' | 'stations';
  depth?: Depth | null;
  verticalDatum?: number;
}

interface Coverage {
  files: CoverageFile[];
}

interface S111File {
  notModified: false;
  etag: string;
  fileName: string;
  pipeTo: (w: NodeJS.WritableStream) => Promise<void>;
  destroy: () => void;
}

type S111Result = { notModified: true; etag: string; fileName: string } | S111File;

interface S111Options {
  layout?: 'grid' | 'stations';
  depth?: number;
  verticalDatum?: number;
  res?: number;
  ifNoneMatch?: string;
  signal?: AbortSignal;
}

/** The part of signalk-tidal-currents' handle (apiVersion 1) this feed uses; `s104` and `onChange` came later. */
export interface TidalCurrentsHandle {
  apiVersion: 1;
  coverage: (bbox: Bbox, opts?: { quantity?: 'current' | 'waterLevel' }) => Promise<Coverage>;
  s111: (bbox: Bbox, opts?: S111Options) => Promise<S111Result>;
  s104?: (bbox: Bbox, opts?: S111Options) => Promise<S111Result>;
  onChange?: (listener: (event: unknown) => void) => () => void;
}

export function isTidalCurrentsHandle(value: unknown): value is TidalCurrentsHandle {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const v = value as Partial<TidalCurrentsHandle>;
  return v.apiVersion === 1 && typeof v.coverage === 'function' && typeof v.s111 === 'function';
}

/** A rejection of the handle: `CurrentsApiError` carries the HTTP status and body. */
function errorStatus(error: unknown): { status?: number; body?: Record<string, unknown> } {
  if (error === null || typeof error !== 'object') {
    return {};
  }
  const e = error as { status?: unknown; body?: unknown };
  return {
    status: typeof e.status === 'number' ? e.status : undefined,
    body:
      e.body !== null && typeof e.body === 'object'
        ? (e.body as Record<string, unknown>)
        : undefined
  };
}

/** A checked smaller stride from a 413 answer, if it suggests one. */
export function suggestedRes(body: Record<string, unknown> | undefined): number | undefined {
  const suggestion = body?.suggestion;
  const first: unknown = Array.isArray(suggestion) ? suggestion[0] : suggestion;
  if (first === null || typeof first !== 'object') {
    return undefined;
  }
  const res = (first as { res?: unknown }).res;
  return typeof res === 'number' && Number.isInteger(res) && res > 1 ? res : undefined;
}

const wrapLongitude = (lon: number): number => ((((lon + 180) % 360) + 360) % 360) - 180;

/** The box `radiusNm` around `at`; it runs east across 180 (west > east) where it reaches it. */
export function boxAround(at: VesselPosition, radiusNm: number): Bbox {
  const dLat = radiusNm / NM_PER_DEGREE;
  const south = Math.max(-MAX_LATITUDE, at.latitude - dLat);
  const north = Math.min(MAX_LATITUDE, at.latitude + dLat);
  const widest = Math.max(Math.abs(south), Math.abs(north));
  const dLon = Math.min(179.999, dLat / Math.cos((widest * Math.PI) / 180));
  return {
    west: wrapLongitude(at.longitude - dLon),
    south,
    east: wrapLongitude(at.longitude + dLon),
    north
  };
}

/** Distance in nautical miles (equirectangular, plenty for a share of the radius). */
export function distanceNm(a: VesselPosition, b: VesselPosition): number {
  const dLat = a.latitude - b.latitude;
  const dLon =
    wrapLongitude(a.longitude - b.longitude) *
    Math.cos((((a.latitude + b.latitude) / 2) * Math.PI) / 180);
  return Math.hypot(dLat, dLon) * NM_PER_DEGREE;
}

export interface ForecastGroup {
  key: string;
  product: ForecastProduct;
  opts: S111Options;
}

/**
 * The files `coverage()` lists, one request each: S-111 by layout and depth,
 * and S-104 on one vertical datum only, a chart datum where there is one, as
 * files on two datums over one area would contradict each other.
 */
export function forecastGroups(coverage: Coverage, withLevels: boolean): ForecastGroup[] {
  const groups = new Map<string, ForecastGroup>();
  for (const file of coverage.files) {
    if (file.product !== 'S-111') {
      continue;
    }
    const depth = file.depth ? file.depth.depth : undefined;
    const key = `S-111:${file.layout}:${depth === undefined ? 'surface' : String(depth)}`;
    groups.set(key, {
      key,
      product: 'S-111',
      opts: depth === undefined ? { layout: file.layout } : { layout: file.layout, depth }
    });
  }
  const datums = coverage.files
    .filter((file) => file.product === 'S-104' && typeof file.verticalDatum === 'number')
    .map((file) => file.verticalDatum as number);
  const rank = (datum: number): number => {
    const at = DATUM_ORDER.indexOf(datum);
    return at === -1 ? DATUM_ORDER.length : at;
  };
  const datum = datums.sort((a, b) => rank(a) - rank(b))[0];
  if (withLevels && datum !== undefined) {
    const key = `S-104:${String(datum)}`;
    groups.set(key, { key, product: 'S-104', opts: { verticalDatum: datum } });
  }
  return [...groups.values()];
}

interface Placed {
  fileName: string;
  product: ForecastProduct;
  etag: string;
}

export interface TidalCurrentsFeedOptions {
  /** The exchange set's folder, in the chart folder. */
  dir: string;
  radiusNm: number;
  position: () => VesselPosition | null;
  log: { debug: (msg: string) => void; error: (msg: string) => void };
  roundMs?: number;
}

/**
 * Keeps the exchange set in `dir` in step with the handle given to `connect`.
 * Rounds run one at a time; `stop` abandons the one running.
 */
export class TidalCurrentsFeed {
  private handle: TidalCurrentsHandle | null = null;
  private timer: NodeJS.Timeout | undefined;
  private abort: AbortController | null = null;
  private running: Promise<void> | null = null;
  private retryMs: number | undefined;
  private waiting = false;
  private centre: VesselPosition | null = null;
  private placed = new Map<string, Placed>();
  private stopped = false;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly options: TidalCurrentsFeedOptions) {}

  /** The handle the PropertyValue holds now, or null once the plugin stopped. */
  connect(handle: TidalCurrentsHandle | null): void {
    if (handle === this.handle || this.stopped) {
      return;
    }
    this.handle = handle;
    this.abort?.abort();
    clearTimeout(this.timer);
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (handle) {
      if (handle.onChange) {
        this.unsubscribe = handle.onChange(() => {
          this.schedule(0);
        });
      }
      this.schedule(0);
    }
  }

  stop(): void {
    this.stopped = true;
    this.handle = null;
    clearTimeout(this.timer);
    this.abort?.abort();
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Waits for the round in progress; for tests. */
  async settled(): Promise<void> {
    await this.running;
  }

  /** Runs one round now; for tests. */
  async runOnce(): Promise<void> {
    await this.running;
    this.running = this.round();
    await this.running;
  }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      // A timer that fires while another waits for the running round would start a second round beside it.
      if (this.waiting) {
        return;
      }
      this.waiting = true;
      void (async () => {
        await this.running;
        this.waiting = false;
        if (this.stopped || !this.handle) {
          return;
        }
        this.running = this.round();
        await this.running;
        if (!this.stopped && this.handle) {
          const delay = this.retryMs ?? this.options.roundMs ?? ROUND_MS;
          this.retryMs = undefined;
          this.schedule(delay);
        }
      })();
    }, ms);
  }

  private async round(): Promise<void> {
    const handle = this.handle;
    const position = this.options.position();
    if (!handle || !position) {
      return;
    }
    if (
      !this.centre ||
      distanceNm(this.centre, position) > this.options.radiusNm * RECENTRE_SHARE
    ) {
      this.centre = position;
      this.placed.clear();
    }
    const box = boxAround(this.centre, this.options.radiusNm);
    const abort = new AbortController();
    this.abort = abort;
    try {
      if (!claimFolder(this.options.dir)) {
        this.options.log.error(
          `Tidal currents: ${this.options.dir} holds files this plugin did not write; nothing is placed there`
        );
        return;
      }
      const coverage = await handle.coverage(box);
      const next = new Map<string, Placed>();
      let filesWritten = false;
      for (const group of forecastGroups(coverage, handle.s104 !== undefined)) {
        if (abort.signal.aborted) {
          return;
        }
        const fetched = await this.fetchGroup(handle, box, group, abort.signal);
        if (fetched) {
          next.set(group.key, fetched.placed);
          filesWritten ||= fetched.written;
        }
      }
      if (abort.signal.aborted) {
        return;
      }
      this.placed = next;
      writeExchangeSet(this.options.dir, [...next.values()], box, filesWritten);
      this.options.log.debug(
        `Tidal currents: ${String(next.size)} forecast file(s) around ${position.latitude.toFixed(2)},${position.longitude.toFixed(2)}`
      );
    } catch (error) {
      if (abort.signal.aborted) {
        return;
      }
      const { status, body } = errorStatus(error);
      const retry = body?.retryAfterSec;
      if (status === 503 && typeof retry === 'number' && retry > 0) {
        this.retryMs = retry * 1000;
      }
      this.options.log.debug(
        `Tidal currents: no forecast this round${status !== undefined ? ` (${String(status)})` : ''}: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      if (this.abort === abort) {
        this.abort = null;
      }
    }
  }

  private async fetchGroup(
    handle: TidalCurrentsHandle,
    box: Bbox,
    group: ForecastGroup,
    signal: AbortSignal
  ): Promise<{ placed: Placed; written: boolean } | null> {
    const { key, product, opts } = group;
    const previous = this.placed.get(key);
    const ask = async (res?: number): Promise<S111Result> => {
      const options: S111Options = {
        ...opts,
        ...(res !== undefined ? { res } : {}),
        ...(previous && fs.existsSync(path.join(this.options.dir, previous.fileName))
          ? { ifNoneMatch: previous.etag }
          : {}),
        signal
      };
      return product === 'S-104' && handle.s104
        ? handle.s104(box, options)
        : handle.s111(box, options);
    };
    let result: S111Result;
    try {
      result = await ask();
    } catch (error) {
      const { status, body } = errorStatus(error);
      const res = status === 413 ? suggestedRes(body) : undefined;
      if (res === undefined) {
        if (status === 404) {
          return null;
        }
        throw error;
      }
      result = await ask(res);
    }
    if (result.notModified) {
      return {
        placed: { fileName: datasetName(result.fileName, product), product, etag: result.etag },
        written: false
      };
    }
    if (!SOURCE_NAME.test(result.fileName)) {
      result.destroy();
      throw new Error(`unexpected file name ${result.fileName}`);
    }
    const name = datasetName(result.fileName, product);
    const target = path.join(this.options.dir, name);
    const temporary = path.join(this.options.dir, `.${name}.tmp`);
    try {
      await result.pipeTo(fs.createWriteStream(temporary));
      fs.renameSync(temporary, target);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
    return { placed: { fileName: name, product, etag: result.etag }, written: true };
  }
}

/** Takes `dir` for this feed: true when it is missing, empty or already this feed's. */
export function claimFolder(dir: string): boolean {
  const marker = path.join(dir, OWNER_MARKER);
  if (fs.existsSync(marker)) {
    return true;
  }
  fs.mkdirSync(dir, { recursive: true });
  if (fs.readdirSync(dir).length > 0) {
    return false;
  }
  fs.writeFileSync(marker, '');
  return true;
}

/**
 * Lists `files` in the folder's catalog, then removes every other dataset of
 * the feed and partial downloads left by a stop: a file goes in before the
 * catalog names it and leaves after it stops. The catalog is rewritten only
 * when it or a file changed, since its rewrite makes the loader read every
 * chart again.
 */
export function writeExchangeSet(
  dir: string,
  files: readonly { fileName: string; product: ForecastProduct }[],
  box: Bbox,
  filesWritten = true
): void {
  const datasets: CatalogDataset[] = files.map((file) => ({
    file: file.fileName,
    product: file.product,
    bounds: [box.west, box.south, box.east, box.north]
  }));
  const catalog = exchangeCatalog(datasets);
  const target = path.join(dir, CATALOG);
  if (filesWritten || !fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== catalog) {
    const temporary = path.join(dir, `.${CATALOG}.tmp`);
    fs.writeFileSync(temporary, catalog);
    fs.renameSync(temporary, target);
  }
  const keep = new Set(files.map((file) => file.fileName));
  for (const name of fs.readdirSync(dir)) {
    const partial = PARTIAL_NAME.exec(name);
    if (partial ? DATASET_NAME.test(partial[1]) : DATASET_NAME.test(name) && !keep.has(name)) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
  }
}

/** Removes the folder if this feed wrote it. */
export function removeFeedFolder(dir: string): void {
  if (fs.existsSync(path.join(dir, OWNER_MARKER))) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
