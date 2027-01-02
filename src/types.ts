import type { ServerAPI } from '@signalk/server-api';
import type { IRouter, NextFunction, Request, RequestHandler, Response } from 'express';
import type { MBTilesReader } from './utils/mbtiles-reader.js';
import type { PMTilesReader } from './utils/pmtiles-reader.js';
import type { Bbox, MergedCatalog } from './catalog/merged-catalog-schema.js';
import type { ChartTimeBlock } from './utils/time-dimension.js';
import type { ChartCoverage } from './utils/chart-coverage.js';
import type {
  AreaDownloadLimits,
  ExportTerms,
  OnlineTileSource
} from './utils/online-tile-cache.js';
import type { ChartMask, CustomOnlineChart } from './utils/online-charts.js';
import type { PluginListEntry } from './utils/internet-state.js';
import type { ConversionBackend } from './utils/conversion-backend.js';
import type { EncAreaCell } from './utils/enc-area.js';
import type {
  DatasetExchangeSet,
  DatasetProduct,
  S100Dataset,
  S101Cell,
  S101ExchangeSet,
  S101_PRODUCT
} from './utils/s100-exchange-set.js';
import type { EncAreaRequestResult } from './utils/enc-area-request.js';
import type { EncCollection, EncCollectionSummary } from './utils/enc-store.js';

// ---- Plugin Configuration ----
// Runtime-validated via TypeBox in `utils/plugin-config-schema.ts`.
// Re-exported here so existing imports (`from './types.js'`) keep working.

export type { CpuBudgetPreset, PluginConfig } from './utils/plugin-config-schema.js';

// ---- Extended ServerAPI ----
// ServerAPI from @signalk/server-api does not expose app.config or app.get() for route registration.
// The real server object has these properties which plugins rely on.

export interface ServerConfig {
  configPath: string;
  version: string;
  ssl: boolean;
  getExternalPort(): number;
}

export interface ExtendedServerAPI extends ServerAPI {
  config: ServerConfig;
  /** Every installed plugin and whether it is enabled; missing on old servers. */
  getPluginsList?: () => Promise<PluginListEntry[]>;
  /** The server's Express app, for routes outside the plugin's own paths. */
  use?: (path: string, handler: RequestHandler) => void;
}

// ---- Chart Provider (the core data structure) ----

export interface ChartV1Data {
  tilemapUrl: string;
  chartLayers: string[];
}

export interface ChartV2Data {
  url: string;
  layers: string[];
  /**
   * Tile edge length in pixels (256 or 512). Omitted means the
   * conventional 256. Clients that build raster sources (Freeboard-SK's
   * OpenLayers XYZ, MapLibre raster) need this to address 512px tiles on
   * the correct grid; without it a 512px chart renders mis-scaled.
   * Carried on the v2 descriptor only — that's the normalized shape
   * Signal K v2 consumers read.
   */
  tileSize?: number;
}

export type ChartFileFormat =
  'mbtiles' | 'pmtiles' | 'directory' | 'online' | 's101' | 'hdf5' | 'gml';
export type ChartType = 'tilelayer' | string;

export interface ChartProvider {
  _fileFormat: ChartFileFormat;
  _filePath: string;
  _mbtilesHandle?: MBTilesReader;
  _pmtilesHandle?: PMTilesReader;
  _flipY: boolean;

  identifier: string;
  name: string;
  description: string;
  bounds: number[] | undefined;
  minzoom: number | undefined;
  maxzoom: number | undefined;
  format: string;
  type: ChartType;
  scale: number;
  /** Detected tile pixel size (256/512) when known; see ChartV2Data.tileSize. */
  tileSize?: number;
  /** Suggested opacity for overlays such as weather layers (online charts). */
  defaultOpacity?: number;
  /** Time-varying online charts: how often a plotter should re-read the chart, in ms. */
  refreshInterval?: number;
  /** Time-varying online charts: the timeline on offer (charts.time convention). */
  time?: ChartTimeBlock;
  /** Where the chart hides the charts beneath it (utils/chart-coverage.ts). */
  coverage?: ChartCoverage;
  /** Online charts: the catalog entry served, so its timeline can be updated in place. */
  _catalogId?: string;
  /** Online charts served through the plugin: where it fetches their tiles. */
  _offlineSource?: OnlineTileSource;
  /** Whether the plugin keeps the tiles it fetches for `_offlineSource`. */
  _keepTiles?: boolean;
  /** A masked version of a kept online chart: what its tiles have cut away. */
  _mask?: ChartMask;
  /** Whether areas of a chart kept offline may be downloaded in advance. */
  _areaDownload?: boolean;
  /** What an exported copy of a kept chart's tiles must name; absent when none may be made. */
  _exportTerms?: ExportTerms;
  /** An Open Data Charts set's chart: the set's id (`x-odc-set` in its metadata). */
  _openDataSet?: string;
  /** A chart file's inode, size and modification time when it was opened (`ChartTilesChart.revision`). */
  _revision?: string;
  /** What its provider allows an area download to fetch, and how fast. */
  _areaDownloadLimits?: AreaDownloadLimits;
  /** A directory chart's layers from its metadata.json; archives keep theirs in their handle. */
  _vectorLayers?: VectorLayer[];
  /** A directory chart's attribution from its metadata.json; archives keep theirs in their handle. */
  _attribution?: string;
  /** An S-100 exchange set's S-101 cells, served as delivered (`_fileFormat` 's101'). */
  _s101?: S101ExchangeSet;
  /** An S-100 exchange set's datasets of one product, served as delivered (`_fileFormat` 'hdf5' or 'gml'). */
  _datasets?: DatasetExchangeSet;

  v1: ChartV1Data;
  v2: ChartV2Data;
}

export interface SanitizedChart {
  identifier: string;
  name: string;
  description: string;
  bounds: number[] | undefined;
  minzoom: number | undefined;
  maxzoom: number | undefined;
  format: string;
  type: ChartType;
  scale: number;
  tilemapUrl?: string;
  chartLayers?: string[];
  url?: string;
  layers?: string[];
  tileSize?: number;
  defaultOpacity?: number;
  refreshInterval?: number;
  time?: ChartTimeBlock;
  coverage?: ChartCoverage;
}

// ---- Repairable charts ----
// Valid MBTiles that `findCharts` drops because `metadata.bounds` is
// missing (charts-loader's load gate). They have tiles but no usable
// metadata, so they never enter `chartProviders` and have no card in the
// Manage UI. `findRepairableCharts` surfaces them separately so the UI can
// offer a Repair action that derives the missing metadata from the tile
// pyramid and writes it back into the file.

export type RepairReason = 'missing_bounds';

export interface RepairableDerived {
  bounds: number[];
  minzoom: number;
  maxzoom: number;
  format: string;
  tileSize?: number;
}

export interface RepairableChart {
  /** Filename without `.mbtiles` — the `chartProviders` key once repaired. */
  identifier: string;
  /** Absolute path on disk. */
  filePath: string;
  /** Path relative to the chart base — the wire id the repair route POSTs. */
  relativePath: string;
  /** `metadata.name` if present, else the identifier. */
  name: string;
  reason: RepairReason;
  hasTiles: boolean;
  /** What repair would write, also shown as a preview in the UI. */
  derived: RepairableDerived | null;
}

// ---- MBTiles Metadata ----

export interface MBTilesMetadata {
  name?: string;
  id?: string;
  description?: string;
  bounds?: number[];
  center?: number[];
  minzoom?: number;
  maxzoom?: number;
  format?: string;
  type?: string;
  scale?: string;
  vector_layers?: VectorLayer[];
  [key: string]: unknown;
}

export interface VectorLayer {
  id: string;
  [key: string]: unknown;
}

export interface TileResult {
  data: Buffer;
  headers: Record<string, string>;
}

// ---- Download Manager ----

export type DownloadJobStatus = 'queued' | 'downloading' | 'extracting' | 'completed' | 'failed';

export interface DownloadJobOptions {
  saveRaw?: boolean;
}

export interface DownloadJob {
  id: string;
  url: string;
  originalUrl?: string;
  targetDir: string;
  chartName: string;
  saveRaw: boolean;
  status: DownloadJobStatus;
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  extractedFiles: string[];
  targetFiles: string[];
  // Basename of the in-progress .part file in targetDir. Present while a
  // download is running (it survives transient retries so a resumed
  // attempt can continue from its current size); cleared on completion.
  partFile?: string;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  error?: string;
}

// ---- Catalog Manager ----
// Most catalog types are runtime-validated via TypeBox in
// `utils/catalog-schemas.ts`. Re-exported here so existing imports
// (`from './types.js'`) keep working. `CatalogRegistryInfo` is a UI-only
// shape (built in-memory after registering, never parsed from JSON), so
// it stays a plain interface.

export type {
  CatalogCategory,
  CatalogChart,
  CatalogData,
  CatalogHeader,
  CatalogInstall,
  CatalogInstallsMap,
  CatalogRegistryEntry
} from './utils/catalog-schemas.js';

import type { CatalogRegistryEntry } from './utils/catalog-schemas.js';

export interface CatalogRegistryInfo extends CatalogRegistryEntry {
  chartCount: number | null;
  cachedAt: string | null;
  /**
   * What the Chart Catalog filters on, from the catalog's index. `category`
   * above is the download bucket (classifyUrl); these are the user-facing
   * facets, each absent when the catalog doesn't carry it.
   */
  facets: { category?: string; format?: string; bbox?: Bbox };
}

// Result of the last attempt to download the merged chart catalog. Drives the
// Chart Catalog tab's message when a refresh fails or the catalog is unusable.
// `incompatible` means the published catalog uses a newer schemaVersion than
// this plugin reads, which only a plugin update fixes.
export type CatalogFetchStatus = 'ok' | 'error' | 'incompatible' | 'never';

export interface CatalogStatus {
  status: CatalogFetchStatus;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  httpStatus: number | null; // null for network/timeout errors
  message: string | null;
}

// Where each part of the merged catalog comes from, and where to report
// problems with it (shown as attribution in the Chart Catalog tab).
export type CatalogSources = MergedCatalog['sources'];

export type UrlFormat =
  | 'mbtiles'
  | 'zip'
  | 's57-zip'
  | 'rnc-zip'
  | 'pilot-tar'
  | 'shp-basemap'
  | 'bsb'
  | 'tar'
  | 'unknown';

export interface UrlClassification {
  supported: boolean;
  format: UrlFormat;
  label: string;
}

export interface CatalogUpdate {
  chartNumber: string;
  catalogFile: string;
  title: string;
  installedDate: string;
  availableDate: string;
  downloadUrl: string;
  /** Chart-path-relative folder of the installed file, e.g. "Netherlands Inland ENC". '/' means root. */
  installedFolder: string;
}

// ---- Conversion Progress ----

export type ConversionStatus =
  'starting' | 'pulling' | 'extracting' | 'converting' | 'completed' | 'failed';

export interface ConversionProgress {
  status: string;
  message: string;
  log: string[];
  /** Set once a completed conversion's charts are in the chart folder. */
  installed?: boolean;
  /** Set while a completed conversion's charts are being installed. */
  installing?: boolean;
}

export type ConversionProgressMap = Record<string, ConversionProgress>;

// ---- S-57 / RNC Converter ----

export interface S57ConversionResult {
  mbtilesFile: string;
}

/**
 * Structured per-bucket progress of an S-57 conversion, consumed by the
 * Custom Catalogs UI to drive its progress bars; the upload / single-chart
 * catalog flows don't pass an `onProgress` and so never see these. A
 * "bucket" is one IHO band (or the unbanded remainder): the container
 * toolchain runs a tippecanoe per band, then tile-joins them; the
 * WebAssembly toolchain tiles every band in one pass, reported as one bucket.
 */
export interface S57BucketProgress {
  /** `export` = GDAL→GeoJSON, `tiles` = vector tiling, `join` = tile-join. */
  stage: 'export' | 'tiles' | 'join';
  /** 1-based index of the current bucket. */
  bucketIndex: number;
  bucketCount: number;
  /** Human label, e.g. "Band 4" / "Other charts" / "Combining". */
  bucketLabel: string;
  /** 0–100, or -1 when indeterminate. */
  bucketPercent: number;
}

export interface S57ConversionOptions {
  minzoom?: number;
  maxzoom?: number;
  /**
   * Optional human-friendly chart label written into the MBTiles
   * `metadata.name` row after conversion. When the conversion is driven
   * by a catalog click this is the cleaned catalog title; manual
   * uploads leave it undefined and the existing metadata stays in
   * place. See `cleanCatalogTitle` in `utils/catalog-title.ts`.
   */
  displayName?: string;
  /**
   * Optional longer text written into MBTiles `metadata.description`.
   * Typically the full original (un-cleaned) catalog title so chart
   * provenance survives in clients that surface description.
   */
  displayDescription?: string;
  /**
   * Optional structured progress reporter, called as the conversion moves
   * through export → tiles (→ join) for each bucket. Only the Custom
   * Catalogs flow passes this.
   */
  onProgress?: (progress: S57BucketProgress) => void;
  /**
   * Optional cooperative-cancel check, polled between stages (and between
   * bands) — a complement to `signal`, and the only cancel path for a
   * container job on signalk-container < 1.16.0.
   */
  isAborted?: () => boolean;
  /**
   * Optional abort signal. Aborting it kills the in-flight container job
   * (signalk-container >= 1.16.0) or kills the conversion's worker
   * processes, stopping a GDAL export or tiling pass at once rather than at
   * the next stage boundary.
   */
  signal?: AbortSignal;
  /**
   * The toolchain to convert with, when the caller chose one already (a
   * chart set's run, whose cached GeoJSON is keyed by it). Otherwise
   * conversion-backend.ts picks one.
   */
  backend?: ConversionBackend;
  /**
   * Optional source of the GeoJSON for a group of cells, in place of
   * running GDAL on them: it fills `outDir` with `<LAYER>__<cell>.geojson`
   * or `.geojson.gz` files. The chart-set cache passes this to convert
   * from GDAL output it kept from earlier runs.
   */
  geojsonFor?: (encFiles: readonly string[], outDir: string) => Promise<void>;
  /**
   * Optional cells (`.000` files) to convert, in place of those found under
   * the directory given. Converting charts from a folder on the server
   * passes the cells it found there and in its archives.
   */
  cells?: readonly string[];
  /**
   * Optional: called once the chart is built, with the cells it was built
   * from (`.000` files, their updates beside them) and the new file's name,
   * while the cells are still on disk. Keeping them in the shared ENC store
   * goes here. Returns a line for the conversion log; a failure is logged
   * and never fails the conversion.
   */
  keepCells?: (cells: readonly string[], mbtilesFile: string) => Promise<string>;
}

export interface RncConversionResult {
  mbtilesFiles: string[];
}

// ---- File Scanner ----

export interface ScannedChart {
  name: string;
  chartName: string | null;
  size: number | null;
  path: string;
  relativePath: string;
  folder: string;
  dateCreated: number;
  dateModified: number;
  enabled: boolean;
  format?: string;
  type?: string;
  isDirectory?: boolean;
  /** Set for `.onlinechart.json` files: the catalog entry they stand for. */
  online?: {
    catalogId: string;
    custom?: CustomOnlineChart;
    mask?: ChartMask;
    unreadable?: boolean;
  };
}

// ---- Chart State ----

export interface ChartStateEntry {
  enabled: boolean;
}

export type ChartStateMap = Record<string, ChartStateEntry>;

// ---- Folder State ----

export interface FolderStateEntry {
  enabled: boolean;
}

export type FolderStateMap = Record<string, FolderStateEntry>;

export interface FolderStateInfo {
  enabled: boolean;
  effectiveEnabled: boolean;
}

// ---- Callbacks ----

export type StatusCallback = (status: string, message: string) => void;
export type DebugFunction = (...args: unknown[]) => void;

// ---- XML parsing (tilemapresource.xml) ----

export interface TilemapXml {
  TileMap?: {
    Title?: string[];
    TileFormat?: Array<{ $?: { extension?: string } }>;
    BoundingBox?: Array<{
      $?: { minx?: string; miny?: string; maxx?: string; maxy?: string };
    }>;
    TileSets?: Array<{ TileSet?: Array<{ $?: { href?: string } }> }>;
    Metadata?: Array<{ $?: { scale?: string } }>;
  };
}

// ---- Express route helpers ----

export type { IRouter, NextFunction, Request, Response };

/**
 * In-process refresh hook published on globalThis for peer plugins,
 * mirroring signalk-container's `__signalk_containerManager` pattern.
 * Chart producers call it after writing .mbtiles into the charts
 * directory so the provider rescans without an HTTP round-trip.
 */
export interface ChartsProviderRefreshGlobal {
  __signalk_chartsProviderRefresh?: () => Promise<number>;
}

/**
 * The shared ENC store, published on `globalThis.__signalk_chartsProviderEnc`
 * for peer plugins in the same server (signalk-underkeel reads its cells).
 * Published once the plugin has started and withdrawn when it stops; a
 * listener stays subscribed across a restart of this plugin. See
 * `utils/enc-store.ts` for the layout under `root`.
 */
export interface ChartsProviderEncApi {
  apiVersion: number;
  /** Every collection is a folder here: `<root>/<collection>/<CELL>/<CELL>.000`. */
  root: string;
  collections: () => EncCollectionSummary[];
  collection: (id: string) => EncCollection | null;
  /** Called with a collection's id once it was written or removed. Returns the unsubscribe. */
  onChange: (listener: (collectionId: string) => void) => () => void;
  /**
   * What a reader finds of a collection, so it can say why it has no cells.
   * `id` names a collection, the folder under `root`; a chart set's id stands
   * for its collection only where no collection holds that id. Added after
   * the API's first release, like `cellsIn` and `requestArea`: a reader
   * checks they exist.
   */
  state?: (id: string) => EncCollectionStateInfo;
  /**
   * The stored cells reaching an area, `[west, south, east, north]` in
   * degrees: one of each name, in cell name order, the copy of the newest
   * edition and update. A copy of unknown version ranks below those whose
   * version is known; ties, unversioned copies among them, go to the first
   * collection in id order. A cell whose extent is not known reaches every
   * area. Throws a `TypeError` for a box that is not an area (a `NaN`, out
   * of range, south above north).
   */
  cellsIn?: (bbox: readonly [number, number, number, number]) => EncAreaCell[];
  /**
   * Ask for the cells around an area to be downloaded, into the chart set
   * "Around the vessel", when the user turned that on. `requester` names
   * the asking plugin in the log. Ask again when the area changes, or when
   * the answer says to.
   */
  requestArea?: (
    bbox: readonly [number, number, number, number],
    requester: string
  ) => EncAreaRequestResult;
}

/** What a reader finds of a collection (`ChartsProviderEncApi.state`). */
export interface EncCollectionStateInfo {
  /**
   * `ready` to read; `writing` while its cells are written, after which
   * readers are told; `pending` for a chart set whose cells are not
   * downloaded yet (`detail` says whether it is downloading); `absent`
   * when there is no such collection or chart set.
   */
  state: 'ready' | 'writing' | 'pending' | 'absent';
  detail?: string;
  /**
   * The id the collection is stored and read under, when it is not the id
   * asked about: only where no collection holds that id and it is a chart
   * set's whose collection took another. Its cells are under
   * `<root>/<collection>`, and `collection()` and the routes take that id.
   */
  collection?: string;
}

/**
 * The `chartTiles` PropertyValue: other plugins read the tiles of the charts
 * served here in-process, whatever the server's security settings.
 */
export interface ChartTiles {
  /**
   * The tile body as the tile route serves it (a vector tile may be gzipped;
   * shared with the route, so not to be modified). Null where the chart has
   * no tile. Undefined for a chart this server has no copy of (an online
   * chart's tiles are not read either, nor a Multihelm master's chart), and
   * until a start has loaded the charts. Rejects where the route would
   * answer 500.
   */
  getTile(chartId: string, z: number, x: number, y: number): Promise<Uint8Array | null | undefined>;
  /**
   * The charts `getTile` reads now, so a plugin can choose among them
   * without listing the chart resources. Charts Provider 2.26 and later.
   */
  charts(): ChartTilesChart[];
}

/** A chart `ChartTiles.getTile` reads, as `ChartTiles.charts` lists it. */
export interface ChartTilesChart {
  /** The id `getTile` takes. */
  id: string;
  name: string;
  /** `S-57` for vector charts of S-57 layers, as the chart resource says. */
  type: ChartType;
  /** The tile format: `pbf` for vector tiles. */
  format: string;
  /** West, south, east, north, when the chart states them. */
  bounds?: number[];
  minzoom?: number;
  maxzoom?: number;
  /** Where the chart fills its tiles entirely, as the chart resource's `coverage`. */
  coverage?: ChartCoverage;
  /**
   * The Open Data Charts set the chart was built from: data not for
   * navigation, its depths from open data, not from an official ENC.
   */
  openDataSet?: string;
  /**
   * The chart file's inode, size and modification time. It changes when
   * the file is replaced, as when a set is downloaded again: a plugin that
   * keeps what it read from the chart reads it again when this differs. A
   * file overwritten in place with its size and time kept keeps it too.
   * Charts Provider 2.27 and later, for MBTiles and PMTiles charts; absent
   * when the file changed while it was being opened, which a plugin should
   * take as changed.
   */
  revision?: string;
}

/**
 * The `chartsProviderS100` PropertyValue: the S-100 charts served here with
 * the paths of their files, for peer plugins in the same server that read
 * the data itself (depths, hazards, protected areas) rather than draw it.
 * Offered once per server process; `charts` lists what is served at the time
 * of the call, nothing while the plugin is stopped. See `docs/s100.md`.
 */
export interface ChartsProviderS100Api {
  apiVersion: number;
  charts(): S100ChartInfo[];
  /**
   * Called with a chart's id when a chart was added, changed or removed
   * (any chart: an id `charts()` does not list may be another kind), and
   * with none when the charts were read again; read `charts()` then.
   * Stays subscribed across restarts of this plugin. Returns the unsubscribe.
   */
  onChange(listener: (chartId?: string) => void): () => void;
}

/** One S-100 chart: an exchange set's S-101 cells, or its datasets of one product. */
export interface S100ChartInfo {
  /** The chart resource's id. */
  id: string;
  name: string;
  product: typeof S101_PRODUCT | DatasetProduct;
  /** The exchange set's folder on this server. */
  root: string;
  /** West, south, east, north. */
  bounds?: number[];
  /** S-101: each cell, `paths` its base cell and updates in order, absolute. */
  cells?: (S101Cell & { paths: string[] })[];
  /** Other products: each dataset, `path` its file, absolute. */
  datasets?: (S100Dataset & { path: string })[];
  /** S-104, S-111: every instant the files hold, oldest first. */
  instants?: string[];
}

export interface ChartsProviderEncGlobal {
  __signalk_chartsProviderEnc?: ChartsProviderEncApi;
}

/**
 * The `chartsProviderWfs` PropertyValue: the local WFS proxy, for peer plugins
 * in the same server, which read the WFS servers configured as its sources
 * through it. Offered once per server process; each member asks for the proxy
 * running at the time, and gives none while the plugin is stopped or the
 * proxy is off. See `docs/wfs-proxy.md`.
 */
export interface ChartsProviderWfsApi {
  apiVersion: number;
  /**
   * The proxy's URL standing in for the WFS at `upstream`, a base URL with no
   * query: requests go to it with the query they would send upstream. Undefined
   * when `upstream` is not proxied, or no proxy runs. Ask for each read: the
   * URL holds this process's port, which a restart of this plugin keeps when
   * it is free.
   */
  proxyUrl: (upstream: string) => string | undefined;
  /** The upstream WFS base URLs proxied; none while no proxy runs. */
  upstreams: () => string[];
  /** What the store holds: features, areas held whole, bytes on disk; undefined while no proxy runs. */
  stats: () => { features: number; areas: number; bytes: number } | undefined;
}
