import path from 'path';
import { promises as fs, statSync, type BigIntStats } from 'fs';
import { parseStringPromise } from 'xml2js';
import { open as openMbtiles } from './utils/mbtiles-reader.js';
import { PMTilesReader, pmtilesBounds } from './utils/pmtiles-reader.js';
import { COVERAGE_METADATA_KEY, parseCoverage } from './utils/chart-coverage.js';
import { OPEN_DATA_SET_METADATA_KEY } from './utils/open-data/tiles.js';
import {
  isSetRootFolder,
  encodingOf,
  readExchangeSets,
  S101_PRODUCT,
  setBounds
} from './utils/s100-exchange-set.js';
import type { DatasetExchangeSet, S101ExchangeSet } from './utils/s100-exchange-set.js';
import type { ChartTimeBlock } from './utils/time-dimension.js';
import { forecastInstants } from './utils/s100-forecast-times.js';
import {
  isOnlineChartFile,
  onlineChartProvider,
  readOnlineChartFile,
  type OnlineChartResolver
} from './utils/online-charts.js';
import type { MBTilesReader } from './utils/mbtiles-reader.js';
import type {
  ChartProvider,
  RepairableChart,
  RepairableDerived,
  TilemapXml,
  VectorLayer
} from './types.js';

const KNOWN_CHART_TYPES = new Set(['tilelayer', 's-57', 'mapstylejson', 'tilejson', 'wms', 'wmts']);

// S-57 object-class layer names that only ever appear in ENC-derived vector
// tiles. Freeboard only applies its land/depth S-57 style when the served
// chart type is `S-57`; a chart whose `type=S-57` metadata row failed to get
// written (e.g. the post-conversion patch couldn't open the file read-write
// under Docker/rootful-podman — issue #157) still carries these layers, so we
// can recognize it as S-57 from the tile schema and style it correctly instead
// of serving it as a generic, unstyled vector tilelayer (freeboard-sk #436).
const S57_LAYER_MARKERS = ['LNDARE', 'DEPARE', 'DEPCNT', 'COALNE', 'SOUNDG'];

function looksLikeS57(format: string | undefined, layerIds: string[]): boolean {
  if ((format ?? '').toLowerCase() !== 'pbf') {
    return false;
  }
  return layerIds.some((id) => S57_LAYER_MARKERS.includes(id));
}

function resolveChartType(
  metadataType: string | undefined,
  format?: string,
  layerIds: string[] = []
): string {
  if (metadataType && KNOWN_CHART_TYPES.has(metadataType.toLowerCase())) {
    return metadataType;
  }
  // The metadata `type` is missing or unrecognized (tippecanoe's default
  // `overlay`, or an un-patched file). Recover the S-57 type from the tile
  // schema so the chart still gets its proper style; otherwise fall back to a
  // plain tilelayer.
  if (looksLikeS57(format, layerIds)) {
    return 'S-57';
  }
  return 'tilelayer';
}

/** Releases a provider's open file, whichever kind of chart it is. */
export function closeChartHandle(chart: ChartProvider): void {
  try {
    chart._mbtilesHandle?.close();
  } catch {
    // Already closed — nothing to release.
  }
  chart._pmtilesHandle?.close().catch(() => undefined);
}

/**
 * @param resolveOnline Looks up the catalog entry an `.onlinechart.json`
 *   file refers to. Online charts whose entry is unknown are not served.
 * @param masksReady Whether masked chart versions can be served yet: they
 *   need the land index, and are left out until it is built.
 * @param readable Receives the path of every chart that opened, also of one
 *   another chart's identifier displaced, which is valid but not served.
 */
export async function findCharts(
  chartBaseDir: string,
  resolveOnline: OnlineChartResolver = () => undefined,
  masksReady = false,
  readable?: Set<string>
): Promise<Record<string, ChartProvider>> {
  // A directory-read failure must reject so callers can tell a failed scan
  // apart from an empty-but-readable directory — swallowing it here used to
  // make an unreadable charts directory look like "zero charts, success".
  // Individual chart files that fail to open are still skipped
  // (openMbtilesFile returns null), so one corrupt .mbtiles cannot fail
  // the walk.
  //
  // The walk opens a sqlite handle per chart as it goes, and an unreadable
  // SUBdirectory throws after earlier charts already have theirs. Those
  // handles never reach a caller, so nothing else can close them — and on
  // Windows each one locks its .mbtiles. Release them here before
  // rethrowing; the rejection itself is the contract and must survive.
  const opened: ChartProvider[] = [];
  try {
    const results = await findChartsRecursive(chartBaseDir, opened, resolveOnline, masksReady);
    const filtered = results.filter((c): c is ChartProvider => c !== null);
    for (const chart of filtered) {
      if (chart._filePath) {
        readable?.add(chart._filePath);
      }
    }
    // A set's dataset charts (S-102, S-122, …) take identifiers made from the set's, so they give way to every
    // chart named by its own file or folder: they must never displace one (the startup sweep
    // would take a displaced .mbtiles for an invalid file).
    const named = filtered.filter((c) => !c._datasets);
    const derived = filtered.filter((c) => c._datasets);
    const charts = named.reduce<Record<string, ChartProvider>>((result, chart) => {
      // Two folders can hold the same .mbtiles basename, which yields the same
      // identifier (zip extraction disambiguates on import, but a directory
      // assembled by hand need not). The loser of that collision drops out of
      // the returned map, so close its handle here — nothing downstream can
      // reach it, and on Windows it would lock that file for good.
      const displaced = result[chart.identifier];
      if (displaced && displaced !== chart) {
        closeChartHandle(displaced);
      }
      result[chart.identifier] = chart;
      return result;
    }, {});
    for (const chart of derived) {
      const identifier = freeIdentifier(chart.identifier, charts);
      charts[identifier] =
        identifier === chart.identifier ? chart : withIdentifier(chart, identifier);
    }
    return charts;
  } catch (err) {
    for (const chart of opened) {
      closeChartHandle(chart);
    }
    throw err;
  }
}

async function findChartsRecursive(
  currentDir: string,
  /** Every provider opened so far, so a throw mid-walk can still close them. */
  opened: ChartProvider[],
  resolveOnline: OnlineChartResolver,
  masksReady: boolean,
  /** Whether `currentDir` is an exchange set's folder: its S100_ROOT is the set's, not a chart. */
  inSet = false
): Promise<(ChartProvider | null)[]> {
  const files = await fs.readdir(currentDir, { withFileTypes: true });
  const results: (ChartProvider | null)[][] = [];

  for (const file of files) {
    const filePath = path.resolve(currentDir, file.name);
    const isMbtilesFile = file.name.match(/\.mbtiles$/i);
    const isDirectory = file.isDirectory();

    if (isMbtilesFile || (file.isFile() && /\.pmtiles$/i.test(file.name))) {
      const chart = isMbtilesFile
        ? await openMbtilesFile(filePath, file.name)
        : await openPmtilesFile(filePath, file.name);
      if (chart) {
        opened.push(chart);
      }
      results.push([chart]);
    } else if (file.isFile() && isOnlineChartFile(file.name)) {
      const online = readOnlineChartFile(filePath);
      results.push([
        online ? onlineChartProvider(filePath, online, resolveOnline, masksReady) : null
      ]);
    } else if (isDirectory) {
      if (
        file.name.startsWith('.') ||
        file.name === 'node_modules' ||
        (inSet && isSetRootFolder(file.name))
      ) {
        results.push([]);
        continue;
      }

      const tileFolder = await directoryToMapInfo(filePath, file.name);
      const charts = tileFolder ? [tileFolder] : await exchangeSetProviders(filePath, file.name);
      results.push(charts);
      // A set of dataset products alone (no S-101) is no chart folder: charts beside its catalog are still read.
      if (!charts.some((c) => !c._datasets)) {
        results.push(
          await findChartsRecursive(filePath, opened, resolveOnline, masksReady, charts.length > 0)
        );
      }
    } else {
      results.push([]);
    }
  }

  return results.flat();
}

/**
 * The file's inode, size and modification time: what `ChartTilesChart.revision` gives. A set
 * downloaded again is renamed into place, so it has a new inode even if it kept the old time.
 * Nanoseconds, as the file system keeps them: a millisecond would hide an overwrite within it.
 */
const revisionOf = (stat: BigIntStats): string => `${stat.ino}-${stat.size}-${stat.mtimeNs}`;

async function fileRevision(file: string): Promise<string> {
  return revisionOf(await fs.stat(file, { bigint: true }));
}

// The revision read before opening, if the file still has it: a file replaced while it was
// opened may be either file in the reader, so it gets none (no tile version) until its next
// load. Synchronous: no I/O turn between opening the reader and returning it.
function keptRevision(file: string, before: string): string | undefined {
  return revisionOf(statSync(file, { bigint: true })) === before ? before : undefined;
}

async function openMbtilesFile(file: string, filename: string): Promise<ChartProvider | null> {
  // Held outside the try so the catch can close it if anything after
  // openMbtiles resolves throws — tile-size probing, or building the provider
  // from the metadata. Defensive: openMbtiles already validates the file (and
  // closes its own reader when that probe rejects), and getInfo() below is
  // memoized from that probe, so no input is known to reach this catch with a
  // reader open. Cheap insurance on a path that returns null either way,
  // because an unclosed handle locks the .mbtiles on Windows.
  let reader: MBTilesReader | undefined;
  try {
    const before = await fileRevision(file);
    reader = await openMbtiles(file);
    const revision = keptRevision(file, before);
    const metadata = reader.getInfo();

    if (!metadata || Object.keys(metadata).length === 0 || metadata.bounds === undefined) {
      reader.close();
      return null;
    }

    const identifier = filename.replace(/\.mbtiles$/i, '');

    const vectorLayers = metadata.vector_layers ? parseVectorLayers(metadata.vector_layers) : [];

    // Advertise a non-256 tile size so clients build the raster source on
    // the right grid. We only read PNG dimensions (getTilePixelSize) and
    // only carry the field when it isn't the conventional 256, keeping the
    // common case's descriptor unchanged.
    const tileSize = readTileSize(metadata.format, reader);
    const coverage = parseCoverage(metadata[COVERAGE_METADATA_KEY]);
    const openDataSet = metadata[OPEN_DATA_SET_METADATA_KEY];

    const data: ChartProvider = {
      _fileFormat: 'mbtiles',
      _filePath: file,
      _revision: revision,
      _mbtilesHandle: reader,
      _flipY: false,
      ...(typeof openDataSet === 'string' && openDataSet !== ''
        ? { _openDataSet: openDataSet }
        : {}),

      identifier,
      name: metadata.name ?? metadata.id ?? identifier,
      description: metadata.description ?? '',
      bounds: mbtilesBounds(metadata.bounds, reader),
      minzoom: metadata.minzoom,
      maxzoom: metadata.maxzoom,
      format: metadata.format ?? 'png',
      type: resolveChartType(metadata.type, metadata.format, vectorLayers),
      scale: parseInt(metadata.scale ?? '', 10) || 250000,
      ...(tileSize !== undefined ? { tileSize } : {}),
      ...(coverage !== undefined ? { coverage } : {}),

      v1: {
        tilemapUrl: `~tilePath~/${identifier}/{z}/{x}/{y}`,
        chartLayers: vectorLayers
      },

      v2: {
        url: `~tilePath~/${identifier}/{z}/{x}/{y}`,
        layers: vectorLayers,
        ...(tileSize !== undefined ? { tileSize } : {})
      }
    };
    return data;
  } catch (e) {
    console.error(`Error loading chart ${file}`, e instanceof Error ? e.message : String(e));
    try {
      reader?.close();
    } catch {
      // Already closed, or never opened — nothing to release.
    }
    return null;
  }
}

async function openPmtilesFile(file: string, filename: string): Promise<ChartProvider | null> {
  let reader: PMTilesReader | undefined;
  try {
    const before = await fileRevision(file);
    reader = await PMTilesReader.open(file);
    const revision = keptRevision(file, before);
    const { header, metadata, format } = reader;
    const identifier = filename.replace(/\.pmtiles$/i, '');
    const vectorLayers = Array.isArray(metadata.vector_layers)
      ? parseVectorLayers(metadata.vector_layers)
      : [];

    return {
      _fileFormat: 'pmtiles',
      _filePath: file,
      _revision: revision,
      _pmtilesHandle: reader,
      _flipY: false,

      identifier,
      name: typeof metadata.name === 'string' && metadata.name ? metadata.name : identifier,
      description: typeof metadata.description === 'string' ? metadata.description : '',
      bounds: pmtilesBounds(header, metadata),
      minzoom: header.minZoom,
      maxzoom: header.maxZoom,
      format,
      type: resolveChartType(
        typeof metadata.type === 'string' ? metadata.type : undefined,
        format,
        vectorLayers
      ),
      scale: parseInt(typeof metadata.scale === 'string' ? metadata.scale : '', 10) || 250000,

      v1: {
        tilemapUrl: `~tilePath~/${identifier}/{z}/{x}/{y}`,
        chartLayers: vectorLayers
      },

      v2: {
        url: `~tilePath~/${identifier}/{z}/{x}/{y}`,
        layers: vectorLayers
      }
    };
  } catch (e) {
    console.error(`Error loading chart ${file}`, e instanceof Error ? e.message : String(e));
    await reader?.close().catch(() => undefined);
    return null;
  }
}

/** Some exporters write ±179.99… for the full width rather than ±180. */
const FULL_WIDTH_MIN_SPAN_DEG = 359.9;

/**
 * Tools that cannot express a box crossing the antimeridian write
 * `[-180, s, 180, n]` for one. When the file's bounds span every longitude
 * but its tiles straddle the antimeridian, publish the tiles' crossing extent
 * (west > east) with the file's latitudes.
 */
function mbtilesBounds(bounds: number[], reader: MBTilesReader): number[] {
  const [west, south, east, north] = bounds;
  if (bounds.length !== 4 || east - west < FULL_WIDTH_MIN_SPAN_DEG) {
    return bounds;
  }
  const span = reader.deriveAntimeridianSpan();
  return span ? [span[0], south, span[1], north] : bounds;
}

function parseVectorLayers(layers: VectorLayer[]): string[] {
  return layers.map((l) => l.id);
}

/** The scale a cell's catalog entry gives when it gives none: the usual chart default. */
const DEFAULT_SCALE = 250000;

/**
 * An S-100 exchange set's charts: its S-101 cells as one, the datasets of
 * each other product as another (`<identifier>-s102`, `-s104`, `-s111`,
 * `-s122`),
 * each listing its files at its URL; a plotter fetches them as delivered
 * and draws them itself.
 */
async function exchangeSetProviders(dir: string, identifier: string): Promise<ChartProvider[]> {
  const products = await readExchangeSets(dir);
  for (const set of products?.datasets ?? []) {
    const instants = await forecastInstants(set);
    if (instants.length) {
      set.instants = instants;
    }
  }
  return [
    ...(products?.s101 ? [s101Provider(dir, identifier, products.s101)] : []),
    ...(products?.datasets ?? []).map((set) =>
      datasetProvider(dir, `${identifier}-${set.product.replace('-', '').toLowerCase()}`, set)
    )
  ];
}

/** `identifier`, or the first of `identifier-2`, `identifier-3`, … that no chart has. */
export function freeIdentifier(identifier: string, taken: Record<string, unknown>): string {
  let candidate = identifier;
  for (let n = 2; candidate in taken; n++) {
    candidate = `${identifier}-${String(n)}`;
  }
  return candidate;
}

function withIdentifier(chart: ChartProvider, identifier: string): ChartProvider {
  return chart._datasets ? datasetProvider(chart._filePath, identifier, chart._datasets) : chart;
}

const counted = (n: number, product: string, one: string, many: string): string =>
  `${String(n)} ${product} ${n === 1 ? one : many}`;

function s101Provider(dir: string, identifier: string, set: S101ExchangeSet): ChartProvider {
  const url = `~tilePath~/${encodeURIComponent(identifier)}/cells`;
  return {
    _fileFormat: 's101',
    _filePath: dir,
    _flipY: false,
    _s101: set,
    identifier,
    name: identifier,
    description: counted(set.cells.length, S101_PRODUCT, 'cell', 'cells'),
    bounds: setBounds(set.cells),
    minzoom: undefined,
    maxzoom: undefined,
    format: 'iso8211',
    type: S101_PRODUCT,
    scale: Math.max(
      ...set.cells.map((c) => c.optimumDisplayScale ?? c.minimumDisplayScale ?? DEFAULT_SCALE)
    ),
    v1: { tilemapUrl: url, chartLayers: [] },
    v2: { url, layers: [] }
  };
}

function datasetProvider(dir: string, identifier: string, set: DatasetExchangeSet): ChartProvider {
  const url = `~tilePath~/${encodeURIComponent(identifier)}/datasets`;
  return {
    _fileFormat: encodingOf(set.product),
    _filePath: dir,
    _flipY: false,
    _datasets: set,
    identifier,
    name: identifier,
    description: counted(set.datasets.length, set.product, 'dataset', 'datasets'),
    bounds: setBounds(set.datasets),
    minzoom: undefined,
    maxzoom: undefined,
    format: encodingOf(set.product),
    type: set.product,
    scale: DEFAULT_SCALE,
    ...forecastTime(set),
    v1: { tilemapUrl: url, chartLayers: [] },
    v2: { url, layers: [] }
  };
}

/**
 * The timeline of a set's forecasts (water levels, currents): "live" is now, and every
 * instant from the first to the last exists already. From the instants the dataset files
 * hold: a regular step where they are evenly spaced, else the instants themselves. Where
 * a file could not be read, from the catalog's temporal extents, with no step; the plotter
 * then takes the frame nearest the instant it asks for.
 */
function forecastTime(set: DatasetExchangeSet): { time?: ChartTimeBlock } {
  const instants = set.instants ?? [];
  if (instants.length === 1) {
    const [only] = instants;
    return { time: { current: true, forecast: true, from: only, to: only, values: instants } };
  }
  if (instants.length > 1) {
    const ms = instants.map((t) => Date.parse(t));
    const step = ms[1] - ms[0];
    const from = instants[0];
    const to = instants[instants.length - 1];
    return ms.every((t, i) => i === 0 || t - ms[i - 1] === step)
      ? { time: { current: true, forecast: true, from, to, step } }
      : { time: { current: true, forecast: true, from, to, values: instants } };
  }
  const extents = set.datasets.flatMap((d) => (d.temporalExtent ? [d.temporalExtent] : []));
  if (set.product === 'S-102' || extents.length === 0) {
    return {};
  }
  const from = extents.map((e) => e.begin).reduce((a, b) => (b < a ? b : a));
  const to = extents.map((e) => e.end).reduce((a, b) => (b > a ? b : a));
  return { time: { current: true, forecast: true, from, to } };
}

// The format names the tile files' extension, so it must not lead out of the folder.
const isPlainTileFormat = (format: string | undefined): boolean =>
  format !== undefined && /^[a-z0-9]+$/i.test(format);

export async function directoryToMapInfo(
  file: string,
  identifier: string
): Promise<ChartProvider | null> {
  let info: Partial<ChartProvider> | null;

  const tilemapResource = path.join(file, 'tilemapresource.xml');
  const metadataJson = path.join(file, 'metadata.json');

  try {
    await fs.stat(tilemapResource);
    info = {
      ...(await parseTilemapResource(tilemapResource)),
      ...(await readMetadataJsonExtras(metadataJson))
    };
  } catch {
    try {
      await fs.stat(metadataJson);
      info = await parseMetadataJson(metadataJson);
    } catch {
      return null;
    }
  }

  try {
    if (info) {
      if (!info.format) {
        console.error(`Missing format metadata for chart ${identifier}`);
        return null;
      }
      if (!isPlainTileFormat(info.format)) {
        console.error(`Chart ${identifier} names no plain tile format: ${info.format}`);
        return null;
      }

      info.identifier = identifier;
      info._fileFormat = 'directory';
      info._filePath = file;

      info.v1 = {
        tilemapUrl: `~tilePath~/${identifier}/{z}/{x}/{y}`,
        chartLayers: []
      };

      info.v2 = {
        url: `~tilePath~/${identifier}/{z}/{x}/{y}`,
        layers: []
      };

      return info as ChartProvider;
    }
    return null;
  } catch (e) {
    console.error(`Error getting charts from ${file}`, e instanceof Error ? e.message : String(e));
    return null;
  }
}

/** Whether the loader serves this folder as a tile folder: its tilemapresource.xml names a format. */
export async function isTileFolder(dir: string): Promise<boolean> {
  try {
    return isPlainTileFormat(
      (await parseTilemapResource(path.join(dir, 'tilemapresource.xml'))).format
    );
  } catch {
    return false;
  }
}

async function parseTilemapResource(tilemapResource: string): Promise<Partial<ChartProvider>> {
  const data = await fs.readFile(tilemapResource);
  const parsed = (await parseStringPromise(data)) as TilemapXml;
  const result = parsed.TileMap;
  const name = result?.Title?.[0];
  const format = result?.TileFormat?.[0]?.$?.extension;
  const scale = result?.Metadata?.[0]?.$?.scale;
  const bbox = result?.BoundingBox?.[0]?.$;

  const tileSets = result?.TileSets?.[0]?.TileSet ?? [];
  const zoomLevels = tileSets
    .map((set) => parseInt(set.$?.href ?? ''))
    .filter((n) => Number.isFinite(n));

  return {
    _flipY: true,
    name: name ?? '',
    description: name ?? '',
    bounds: bbox
      ? [
          parseFloat(bbox.minx ?? '0'),
          parseFloat(bbox.miny ?? '0'),
          parseFloat(bbox.maxx ?? '0'),
          parseFloat(bbox.maxy ?? '0')
        ]
      : undefined,
    minzoom: zoomLevels.length > 0 ? Math.min(...zoomLevels) : undefined,
    maxzoom: zoomLevels.length > 0 ? Math.max(...zoomLevels) : undefined,
    format: format ?? '',
    type: 'tilelayer',
    scale: parseInt(scale ?? '') || 250000,
    identifier: '',
    _filePath: ''
  };
}

/** `vector_layers` of a metadata.json: top level (mb-util) or inside its `json` string (tippecanoe). */
function metadataVectorLayers(metadata: Record<string, unknown>): VectorLayer[] | undefined {
  let layers = metadata.vector_layers;
  if (layers === undefined && typeof metadata.json === 'string') {
    try {
      layers = (JSON.parse(metadata.json) as { vector_layers?: unknown }).vector_layers;
    } catch {
      return undefined;
    }
  }
  return Array.isArray(layers)
    ? layers.filter(
        (l): l is VectorLayer =>
          l !== null && typeof l === 'object' && typeof (l as { id?: unknown }).id === 'string'
      )
    : undefined;
}

/** What a TileJSON needs from a metadata.json that the chart resource does not keep. */
function metadataJsonExtras(
  metadata: Record<string, unknown>
): Pick<ChartProvider, '_vectorLayers' | '_attribution'> {
  const vectorLayers = metadataVectorLayers(metadata);
  return {
    ...(vectorLayers ? { _vectorLayers: vectorLayers } : {}),
    ...(typeof metadata.attribution === 'string' && metadata.attribution
      ? { _attribution: metadata.attribution }
      : {})
  };
}

/** The metadata.json beside a tilemapresource.xml, which describes the tiles only. */
async function readMetadataJsonExtras(
  metadataJsonPath: string
): Promise<Pick<ChartProvider, '_vectorLayers' | '_attribution'>> {
  try {
    const txt = await fs.readFile(metadataJsonPath, { encoding: 'utf8' });
    return metadataJsonExtras(JSON.parse(txt) as Record<string, unknown>);
  } catch {
    return {};
  }
}

async function parseMetadataJson(metadataJsonPath: string): Promise<Partial<ChartProvider>> {
  const txt = await fs.readFile(metadataJsonPath, { encoding: 'utf8' });
  const metadata = JSON.parse(txt) as Record<string, unknown>;

  function parseBounds(bounds: unknown): number[] | undefined {
    if (typeof bounds === 'string') {
      return bounds.split(',').map((bound) => parseFloat(bound.trim()));
    } else if (Array.isArray(bounds) && bounds.length === 4) {
      return bounds as number[];
    } else {
      return undefined;
    }
  }

  return {
    _flipY: false,
    ...metadataJsonExtras(metadata),
    name: (metadata.name as string | undefined) ?? (metadata.id as string | undefined) ?? '',
    description: (metadata.description as string | undefined) ?? '',
    bounds: parseBounds(metadata.bounds),
    minzoom: parseIntIfNotUndefined(metadata.minzoom),
    maxzoom: parseIntIfNotUndefined(metadata.maxzoom),
    format: (metadata.format as string | undefined) ?? '',
    type: resolveChartType(metadata.type as string | undefined),
    scale: parseInt(typeof metadata.scale === 'string' ? metadata.scale : '', 10) || 250000,
    identifier: '',
    _filePath: ''
  };
}

function parseIntIfNotUndefined(val: unknown): number | undefined {
  const parsed = parseInt(String(val));
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Detect a non-default raster tile size for the chart descriptor. Returns a
 * value only for raster formats (png/jpg/webp or unset, which defaults to
 * png) when the detected size isn't the conventional 256; vector (pbf) and
 * 256px charts get undefined so the descriptor stays minimal.
 */
function readTileSize(format: string | undefined, reader: MBTilesReader): number | undefined {
  if (format === 'pbf') {
    return undefined;
  }
  const size = reader.getTilePixelSize();
  if (size === undefined || size === 256) {
    return undefined;
  }
  return size;
}

/**
 * Find MBTiles that `findCharts` drops because `metadata.bounds` is missing
 * but that have a valid tile pyramid — i.e. they can be repaired by
 * deriving the missing metadata from the tiles table. Directories and
 * already-loadable charts are not returned. The returned `relativePath` is
 * the wire id the repair route expects (mirrors the rename flow's
 * `chartPath`).
 */
export async function findRepairableCharts(chartBaseDir: string): Promise<RepairableChart[]> {
  try {
    const results = await findRepairableRecursive(chartBaseDir, chartBaseDir);
    return results.filter((c): c is RepairableChart => c !== null);
  } catch (err) {
    console.error(
      `Error scanning for repairable charts in ${chartBaseDir}: ${err instanceof Error ? err.message : String(err)}`
    );
    return [];
  }
}

async function findRepairableRecursive(
  currentDir: string,
  baseDir: string
): Promise<(RepairableChart | null)[]> {
  const files = await fs.readdir(currentDir, { withFileTypes: true });
  const results: (RepairableChart | null)[][] = [];

  for (const file of files) {
    const filePath = path.resolve(currentDir, file.name);

    if (file.name.match(/\.mbtiles$/i)) {
      results.push([await inspectMbtilesForRepair(filePath, file.name, baseDir)]);
    } else if (file.isDirectory()) {
      if (file.name.startsWith('.') || file.name === 'node_modules') {
        results.push([]);
        continue;
      }
      results.push(await findRepairableRecursive(filePath, baseDir));
    } else {
      results.push([]);
    }
  }

  return results.flat();
}

/**
 * Mirror of `openMbtilesFile` with the load gate inverted: a chart is
 * repairable when its metadata table is non-empty, `bounds` is missing, and
 * it has tiles to derive bounds from. Anything that already loads (has
 * bounds) or can't be fixed (no tiles) returns null. The read-only reader is
 * always closed before returning.
 */
async function inspectMbtilesForRepair(
  file: string,
  filename: string,
  baseDir: string
): Promise<RepairableChart | null> {
  let reader: MBTilesReader | null = null;
  try {
    reader = await openMbtiles(file);
    const metadata = reader.getInfo();

    // Already loadable, or no metadata at all — not our case.
    if (
      !metadata ||
      Object.keys(metadata).length === 0 ||
      metadata.bounds !== undefined ||
      !reader.hasTiles()
    ) {
      return null;
    }

    const bounds = reader.deriveBoundsFromTiles();
    const zoom = reader.getZoomRangeFromTiles();
    if (!bounds || !zoom) {
      // Tiles present but unreadable extent — can't synthesize bounds.
      return null;
    }

    const format = reader.sniffFormatFromTiles() ?? metadata.format ?? 'png';
    const tileSize = readTileSize(format, reader);

    const identifier = filename.replace(/\.mbtiles$/i, '');
    const derived: RepairableDerived = {
      bounds,
      minzoom: zoom.minzoom,
      maxzoom: zoom.maxzoom,
      format,
      ...(tileSize !== undefined ? { tileSize } : {})
    };

    return {
      identifier,
      filePath: file,
      relativePath: path.relative(baseDir, file),
      name: metadata.name ?? metadata.id ?? identifier,
      reason: 'missing_bounds',
      hasTiles: true,
      derived
    };
  } catch (e) {
    console.error(
      `Error inspecting chart for repair ${file}`,
      e instanceof Error ? e.message : String(e)
    );
    return null;
  } finally {
    reader?.close();
  }
}
