/**
 * Online charts: charts streamed from a provider while the boat has
 * internet (weather layers, online nautical charts, base maps), added from
 * the Chart Catalog.
 *
 * Each added chart is a small `<catalogId>.onlinechart.json` file in the chart
 * folder, so it takes part in everything My Charts does with files —
 * folders, enable/disable, move, delete — without special cases. The file
 * references its catalog entry by id instead of copying the service URL,
 * so a fix to the catalog reaches every boat on the next catalog refresh.
 *
 * A chart added by URL instead carries its service in a `custom` block, the
 * way charts-plugin's online providers do, for services the catalog does not
 * list. Whether its tiles may be kept is the user's call, since only they
 * know the provider's terms.
 */

import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import {
  offlineTemplateProblem,
  type OnlineCatalogChart
} from '../catalog/merged-catalog-schema.js';
import { directoryToMapInfo } from '../charts-loader.js';
import type { ChartProvider } from '../types.js';
import {
  allowsAreaDownload,
  areaDownloadLimits,
  exportTerms,
  needsTileProxy,
  offlineTileSource,
  type OnlineTileSource
} from './online-tile-cache.js';

export const ONLINE_CHART_SUFFIX = '.onlinechart.json';

export const CustomOnlineChartSchema = Type.Object({
  type: Type.Union([Type.Literal('tilelayer'), Type.Literal('WMS')]),
  url: Type.String({ pattern: '^https?://[^\\s]+$', maxLength: 2048 }),
  layers: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { minItems: 1, maxItems: 50 })
  ),
  minzoom: Type.Optional(Type.Integer({ minimum: 0, maximum: 24 })),
  maxzoom: Type.Optional(Type.Integer({ minimum: 0, maximum: 24 })),
  keepOffline: Type.Optional(Type.Boolean())
});

export type CustomOnlineChart = Static<typeof CustomOnlineChartSchema>;

const OpacitySchema = Type.Number({ minimum: 0, maximum: 1 });
/**
 * A masked version of a chart, named for what it keeps. "Water only"
 * (`water-only`) cuts the land away, so imagery underneath shows on land;
 * "Land only" (`land-only`) cuts the water away, so imagery can lie on top of
 * the other charts.
 */
export const ChartMaskSchema = Type.Union([Type.Literal('water-only'), Type.Literal('land-only')]);

export type ChartMask = Static<typeof ChartMaskSchema>;

export const OnlineChartFileSchema = Type.Object({
  catalogId: Type.String({ minLength: 1 }),
  name: Type.String({ minLength: 1 }),
  custom: Type.Optional(CustomOnlineChartSchema),
  // Overrides the catalog entry's defaultOpacity for this file only.
  defaultOpacity: Type.Optional(OpacitySchema),
  mask: Type.Optional(ChartMaskSchema)
});

export type OnlineChartFile = Static<typeof OnlineChartFileSchema>;

/** What a masked version's name and description say it is. */
export const MASK_LABELS: Record<ChartMask, string> = {
  'water-only': 'Water only',
  'land-only': 'Land only'
};

/** What each masked version adds to its chart's description. */
const MASK_DESCRIPTIONS: Record<ChartMask, string> = {
  'water-only': 'Water only: the land is cut away, so a chart or imagery underneath shows there.',
  'land-only':
    'Land only: the water is cut away, so the charts underneath show there. Not for navigation: lakes and most rivers count as land, and it can cover rocks and buoys near the shore.'
};

/**
 * Where a "Land only" version starts, whatever its chart's: it lies on top
 * of the other charts, so they must show through until the user decides.
 */
const LAND_ONLY_OPACITY = 0.7;

/** Credit the OSM land polygons' licence asks for, on every masked version. */
export const LAND_ATTRIBUTION = 'Land polygons © OpenStreetMap contributors (ODbL)';

/** Looks up a catalog entry by id; undefined when the catalog lacks it. */
export type OnlineChartResolver = (catalogId: string) => OnlineCatalogChart | undefined;

/**
 * The id a chart added by URL is known by in place of a catalog id. It names
 * the file its tiles are kept in, so it follows the service: pointing the
 * chart at another URL starts a fresh copy instead of mixing two services.
 */
export function customChartId(custom: CustomOnlineChart): string {
  const hash = createHash('sha256')
    .update(`${custom.type}\n${custom.url}\n${(custom.layers ?? []).join(',')}`)
    .digest('hex');
  return `custom-${hash.slice(0, 12)}`;
}

/** Why a chart added by URL cannot be served, or null when it can. */
export function customOnlineChartProblem(custom: CustomOnlineChart): string | null {
  try {
    new URL(custom.url);
  } catch {
    return 'The URL is not valid';
  }
  if (custom.type === 'WMS' && !custom.layers) {
    return 'A WMS chart needs at least one layer';
  }
  if (custom.type === 'WMS' && /\{[^}]*\}/.test(custom.url)) {
    return 'A WMS URL is the service address, without placeholders: the map requests are made for it';
  }
  const { url } = custom;
  const tiled = /\{z(-\d+)?\}/.test(url) && url.includes('{x}') && /\{-?y\}/.test(url);
  if (custom.type === 'tilelayer' && !tiled && !/\{bbox(_3857)?\}/.test(url)) {
    return 'A tile URL needs {z}, {x} and {y}, or {bbox} or {bbox_3857}';
  }
  // Through the plugin, a placeholder it does not know would reach the
  // provider as literal text; a plotter fills in its own ({s} and the like).
  const proxied = custom.keepOffline === true || needsTileProxy(url);
  const unknown = [...url.matchAll(/\{[^}]*\}/g)]
    .map((m) => m[0])
    .find((p) => !/^\{(z|x|y|-y|z-\d+|bbox|bbox_3857)\}$/.test(p));
  if (custom.type === 'tilelayer' && proxied && unknown) {
    return `${unknown} cannot be used in a chart served through the server`;
  }
  // The plugin serves zoom 24 at most, so a larger offset leaves no tile to fetch.
  if ([...url.matchAll(/\{z-(\d+)\}/g)].some((m) => Number(m[1]) > 24)) {
    return 'The zoom cannot be offset by more than 24';
  }
  if (
    custom.minzoom !== undefined &&
    custom.maxzoom !== undefined &&
    custom.minzoom > custom.maxzoom
  ) {
    return 'The lowest zoom level is above the highest';
  }
  return null;
}

/**
 * The catalog entry for a chart added by URL, built from the file so the
 * rest of the plugin serves and lists it like any catalog chart.
 */
export function customCatalogEntry(custom: CustomOnlineChart): OnlineCatalogChart {
  const { host, origin } = new URL(custom.url);
  return {
    id: customChartId(custom),
    name: host,
    description: `Online chart added by URL, from ${host}.`,
    category: 'navigation',
    bbox: [-180, -85, 180, 85],
    provider: host,
    license: "The provider's terms of use",
    licenseUrl: origin,
    chart: {
      type: custom.type,
      url: custom.url,
      ...(custom.layers ? { layers: custom.layers } : {}),
      ...(custom.minzoom !== undefined ? { minzoom: custom.minzoom } : {}),
      ...(custom.maxzoom !== undefined ? { maxzoom: custom.maxzoom } : {})
    },
    ...(custom.keepOffline ? { offline: {} } : {})
  };
}

/** The catalog entry an online chart file is served from, or undefined when there is none. */
export function onlineChartEntry(
  file: { catalogId: string; custom?: CustomOnlineChart | undefined },
  resolve: OnlineChartResolver
): OnlineCatalogChart | undefined {
  if (!file.custom) {
    return resolve(file.catalogId);
  }
  // A hand-edited file that cannot be served is skipped like a chart the
  // catalog no longer lists, rather than failing every chart's listing.
  return customOnlineChartProblem(file.custom) ? undefined : customCatalogEntry(file.custom);
}

export function isOnlineChartFile(filename: string): boolean {
  return filename.toLowerCase().endsWith(ONLINE_CHART_SUFFIX);
}

/**
 * The chart identifier for a file in the chart folder: its name without the
 * chart-file extension. Every route that maps a file back to its served
 * chart must use this, or online charts get the wrong id.
 */
export function chartIdFromFilename(filename: string): string {
  if (isOnlineChartFile(filename)) {
    return filename.slice(0, -ONLINE_CHART_SUFFIX.length);
  }
  return filename.replace(/\.(mbtiles|pmtiles)$/i, '');
}

/**
 * The name to save a downloaded chart file under in a folder whose entries
 * are `existing`. A file of the same name is replaced as before, but a file
 * that would share its chart id with a different entry (`foo.pmtiles` beside
 * `foo.mbtiles`) gets a numbered name, or one chart would hide the other.
 * `takenIds` are chart ids used elsewhere in the library: ids, not file
 * names, so neither stripped of an extension again nor taken for this file.
 */
export function chartFileNameBeside(
  fileName: string,
  existing: readonly string[],
  takenIds: readonly string[] = []
): string {
  if (existing.includes(fileName)) {
    return fileName;
  }
  const ids = new Set([...existing.map(chartIdFromFilename), ...takenIds]);
  const id = chartIdFromFilename(fileName);
  if (!ids.has(id)) {
    return fileName;
  }
  const ext = fileName.slice(id.length);
  let n = 2;
  while (ids.has(`${id}-${String(n)}`)) {
    n += 1;
  }
  return `${id}-${String(n)}${ext}`;
}

/**
 * chartFileNameBeside for several files staged together. A new name avoids
 * every staged name as well as the folder's, so renaming one staged file
 * never lands on another that is still waiting to be promoted.
 */
export function chartFileNamesBeside(
  staged: readonly string[],
  existing: readonly string[],
  takenIds: readonly string[] = []
): string[] {
  const taken = [...existing];
  return staged.map((fileName) => {
    let free = chartFileNameBeside(fileName, taken, takenIds);
    if (free !== fileName) {
      // A new name also avoids the files still staged, which keep theirs.
      free = chartFileNameBeside(
        fileName,
        [...taken, ...staged.filter((other) => other !== fileName)],
        takenIds
      );
    }
    taken.push(free);
    return free;
  });
}

export function readOnlineChartFile(filePath: string): OnlineChartFile | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (raw !== null && typeof raw === 'object' && 'defaultOpacity' in raw) {
      // A hand-edited opacity out of range falls back to the catalog's,
      // rather than dropping the chart.
      const { defaultOpacity, ...rest } = raw as Record<string, unknown>;
      const file = Value.Check(OpacitySchema, defaultOpacity) ? { ...rest, defaultOpacity } : rest;
      return Value.Check(OnlineChartFileSchema, file) ? file : null;
    }
    return Value.Check(OnlineChartFileSchema, raw) ? raw : null;
  } catch {
    return null;
  }
}

/** What the Edit dialog changes in a chart file; a null opacity goes back to the catalog's. */
export interface OnlineChartFileChanges {
  name?: string;
  defaultOpacity?: number | null;
}

/**
 * Rewrite a chart file's display name or opacity, keeping any other fields.
 * Written to a temporary file and renamed into place, so a power cut or a
 * concurrent scan never sees a half-written file (which would drop the chart).
 */
export function updateOnlineChartFile(filePath: string, changes: OnlineChartFileChanges): boolean {
  if (!readOnlineChartFile(filePath)) {
    return false;
  }
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
  if (changes.name !== undefined) {
    raw.name = changes.name;
  }
  if (changes.defaultOpacity === null) {
    delete raw.defaultOpacity;
  } else if (changes.defaultOpacity !== undefined) {
    raw.defaultOpacity = changes.defaultOpacity;
  }
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf-8');
  fs.renameSync(tmpPath, filePath);
  return true;
}

/**
 * The file-name stem for a catalog id, or for a chart added by URL its
 * lower-cased name. The stem becomes the chart's identifier, which appears
 * in resource URLs and Signal K delta paths, so it keeps to letters,
 * digits, '-' and '_', and avoids the names Windows reserves for devices.
 */
function safeStem(catalogId: string): string {
  const stem = catalogId.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem)) {
    return `${stem}-chart`;
  }
  return stem || 'online-chart';
}

/**
 * Create `<catalogId>.onlinechart.json` in `dir`, choosing "<catalogId>-2"
 * and so on when the name is taken. A chart's identifier is its file stem,
 * shared with every `.mbtiles` and online chart in the whole library, so
 * `takenIds` must hold all of them: an id clash would hide one chart behind
 * the other, and startup cleanup deletes an `.mbtiles` it can't account for.
 * Returns the file name written.
 */
export function writeOnlineChartFile(
  dir: string,
  catalogId: string,
  name: string,
  takenIds: ReadonlySet<string> = new Set(),
  custom?: CustomOnlineChart,
  mask?: ChartMask,
  defaultOpacity?: number
): string {
  fs.mkdirSync(dir, { recursive: true });
  const base = safeStem(custom ? name.toLowerCase() : catalogId);
  // A masked version of a chart added by URL is named after the chart already.
  const stem = mask && !custom ? `${base}-${mask}` : base;
  const file = {
    catalogId,
    name,
    ...(custom ? { custom } : {}),
    ...(mask ? { mask } : {}),
    ...(defaultOpacity !== undefined ? { defaultOpacity } : {})
  };
  const content = `${JSON.stringify(file, null, 2)}\n`;
  for (let n = 1; ; n++) {
    const id = n === 1 ? stem : `${stem}-${String(n)}`;
    if (takenIds.has(id)) {
      continue;
    }
    const filename = `${id}${ONLINE_CHART_SUFFIX}`;
    try {
      // 'wx' fails if the file exists, so two concurrent Adds can't clobber
      // each other's file.
      fs.writeFileSync(path.join(dir, filename), content, { encoding: 'utf-8', flag: 'wx' });
      return filename;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err;
      }
    }
  }
}

/**
 * Whether masked versions can be made of a chart: only of one whose tiles
 * are kept, since a masked tile is a copy too, and never of a masked version.
 */
export function isMaskable(file: OnlineChartFile, entry: OnlineCatalogChart): boolean {
  return file.mask === undefined && offlineTileSource(entry) !== null;
}

/**
 * The source the plugin passes through without keeping its tiles, or null
 * when the plotter fetches the chart itself: a template only the plugin can
 * fill in, or a plain-http service, whose tiles a plotter opened over https
 * may not load (the browser blocks them as mixed content).
 */
function streamedTileSource(chart: OnlineCatalogChart['chart']): OnlineTileSource | null {
  const plainHttp = chart.url.startsWith('http://');
  if (chart.type === 'tilelayer') {
    return needsTileProxy(chart.url) || (plainHttp && offlineTemplateProblem(chart.url) === null)
      ? { kind: 'xyz', url: chart.url }
      : null;
  }
  if (chart.type === 'WMS' && plainHttp && chart.layers && chart.layers.length > 0) {
    return { kind: 'wms', url: chart.url, layers: chart.layers };
  }
  return null;
}

/**
 * The served chart for an online chart file, or null when its catalog entry
 * is unknown (the catalog hasn't loaded yet, or the entry was removed). A
 * masked version is served only once `masksReady`, meaning the land index is
 * built, and only of a chart whose tiles are kept.
 */
export function onlineChartProvider(
  filePath: string,
  file: OnlineChartFile,
  resolve: OnlineChartResolver,
  masksReady = false
): ChartProvider | null {
  const entry = onlineChartEntry(file, resolve);
  if (!entry) {
    return null;
  }
  const { chart } = entry;
  const identifier = chartIdFromFilename(path.basename(filePath));
  const defaultOpacity = file.defaultOpacity ?? chart.defaultOpacity;
  if (file.mask) {
    return masksReady ? maskedChartProvider(filePath, file, file.mask, entry, identifier) : null;
  }
  const offlineSource = offlineTileSource(entry);
  const terms = exportTerms(entry);
  const proxiedSource = offlineSource ?? streamedTileSource(chart);
  if (proxiedSource) {
    // Served by the plugin's tile route as a plain tile layer, whatever the
    // service type, so plotters fetch every tile through the server.
    const tileSize =
      proxiedSource.kind === 'xyz' && (chart.tileSize === 256 || chart.tileSize === 512)
        ? chart.tileSize
        : undefined;
    const url = `~tilePath~/${identifier}/{z}/{x}/{y}`;
    return {
      _fileFormat: 'online',
      _filePath: filePath,
      _flipY: false,
      identifier,
      name: file.name,
      description: entry.description,
      bounds: [...entry.bbox],
      minzoom: chart.minzoom,
      maxzoom: chart.maxzoom,
      format: 'png',
      type: 'tilelayer',
      scale: 250000,
      ...(tileSize !== undefined ? { tileSize } : {}),
      ...(defaultOpacity !== undefined ? { defaultOpacity } : {}),
      ...(entry.temporal ? { refreshInterval: entry.temporal.refreshInterval } : {}),
      _catalogId: entry.id,
      _offlineSource: proxiedSource,
      _keepTiles: offlineSource !== null,
      _areaDownload: allowsAreaDownload(entry),
      _areaDownloadLimits: areaDownloadLimits(entry),
      ...(terms ? { _exportTerms: terms } : {}),
      v1: { tilemapUrl: url, chartLayers: [] },
      v2: { url, layers: [], ...(tileSize !== undefined ? { tileSize } : {}) }
    };
  }
  const layers = chart.layers ?? [];
  // Plotters only lay tiles out on 256 or 512 px grids.
  const tileSize = chart.tileSize === 256 || chart.tileSize === 512 ? chart.tileSize : undefined;
  return {
    _fileFormat: 'online',
    _filePath: filePath,
    _flipY: false,
    identifier,
    name: file.name,
    description: entry.description,
    bounds: [...entry.bbox],
    minzoom: chart.minzoom,
    maxzoom: chart.maxzoom,
    format: chart.type === 'mapstyleJSON' ? 'pbf' : 'png',
    type: chart.type,
    scale: 250000,
    ...(tileSize !== undefined ? { tileSize } : {}),
    ...(defaultOpacity !== undefined ? { defaultOpacity } : {}),
    ...(entry.temporal ? { refreshInterval: entry.temporal.refreshInterval } : {}),
    _catalogId: entry.id,
    v1: { tilemapUrl: chart.url, chartLayers: layers },
    v2: {
      url: chart.url,
      layers,
      ...(tileSize !== undefined ? { tileSize } : {})
    }
  };
}

function maskedChartProvider(
  filePath: string,
  file: OnlineChartFile,
  mask: ChartMask,
  entry: OnlineCatalogChart,
  identifier: string
): ChartProvider | null {
  const source = offlineTileSource(entry);
  if (!source) {
    return null;
  }
  const { chart } = entry;
  const tileSize =
    source.kind === 'xyz' && (chart.tileSize === 256 || chart.tileSize === 512)
      ? chart.tileSize
      : undefined;
  const url = `~tilePath~/${identifier}/{z}/{x}/{y}`;
  // The file's own opacity wins; otherwise Land only starts at its fixed default.
  const maskedOpacity =
    file.defaultOpacity ?? (mask === 'land-only' ? LAND_ONLY_OPACITY : chart.defaultOpacity);
  return {
    _fileFormat: 'online',
    _filePath: filePath,
    _flipY: false,
    identifier,
    name: file.name,
    description: `${entry.description} ${MASK_DESCRIPTIONS[mask]} ${LAND_ATTRIBUTION}.`,
    bounds: [...entry.bbox],
    minzoom: chart.minzoom,
    maxzoom: chart.maxzoom,
    format: 'png',
    type: 'tilelayer',
    scale: 250000,
    ...(tileSize !== undefined ? { tileSize } : {}),
    ...(maskedOpacity !== undefined ? { defaultOpacity: maskedOpacity } : {}),
    _catalogId: entry.id,
    _offlineSource: source,
    _keepTiles: true,
    _mask: mask,
    _areaDownload: allowsAreaDownload(entry),
    _areaDownloadLimits: areaDownloadLimits(entry),
    v1: { tilemapUrl: url, chartLayers: [] },
    v2: { url, layers: [], ...(tileSize !== undefined ? { tileSize } : {}) }
  };
}

export interface OnlineChartFileRef {
  relativePath: string;
  catalogId: string;
  mask?: ChartMask;
}

/** Every online chart file under `basePath`, for the catalog's "Added" state. */
export async function findOnlineChartFiles(
  basePath: string,
  currentPath: string = basePath,
  { strict = false }: { strict?: boolean } = {}
): Promise<OnlineChartFileRef[]> {
  const found: OnlineChartFileRef[] = [];
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(currentPath, { withFileTypes: true });
  } catch (err) {
    // A folder that cannot be read may still hold a chart file; callers that
    // delete what no file uses must not take that for "none".
    if (strict) {
      throw err;
    }
    return found;
  }
  for (const entry of entries) {
    const fullPath = path.join(currentPath, entry.name);
    if (entry.isDirectory()) {
      // A tile directory is a chart, not a folder; walking its thousands of
      // tile files would only cost time. lost+found belongs to the file system
      // of a card used as the chart folder, and the plugin may not read it.
      if (
        !entry.name.startsWith('.') &&
        entry.name !== 'node_modules' &&
        entry.name !== 'lost+found' &&
        !isTileDirectory(fullPath)
      ) {
        found.push(...(await findOnlineChartFiles(basePath, fullPath, { strict })));
      }
    } else if (entry.isFile() && isOnlineChartFile(entry.name)) {
      const file = readOnlineChartFile(fullPath);
      if (file) {
        found.push({
          relativePath: path.relative(basePath, fullPath),
          catalogId: file.catalogId,
          ...(file.mask ? { mask: file.mask } : {})
        });
      } else if (strict) {
        throw new Error(`Cannot read the online chart file ${fullPath}`);
      }
    }
  }
  return found;
}

function isTileDirectory(dirPath: string): boolean {
  return (
    fs.existsSync(path.join(dirPath, 'metadata.json')) ||
    fs.existsSync(path.join(dirPath, 'tilemapresource.xml'))
  );
}

/**
 * Every chart id in the library — `.mbtiles`, `.pmtiles` and online chart file stems,
 * and tile-directory names — whether or not the chart currently loads.
 * A new online chart must avoid all of them (see writeOnlineChartFile).
 * With `skipFilesIn`, the files directly in that folder are left out.
 */
export async function collectChartIds(
  basePath: string,
  currentPath: string = basePath,
  skipFilesIn?: string
): Promise<Set<string>> {
  const ids = new Set<string>();
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(currentPath, { withFileTypes: true });
  } catch {
    return ids;
  }
  for (const entry of entries) {
    const fullPath = path.join(currentPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue;
      }
      if (isTileDirectory(fullPath)) {
        ids.add(entry.name);
      }
      // A folder the loader does not take as a tile chart is read through, as the loader does.
      if ((await directoryToMapInfo(fullPath, entry.name)) === null) {
        for (const id of await collectChartIds(basePath, fullPath, skipFilesIn)) {
          ids.add(id);
        }
      }
    } else if (
      entry.isFile() &&
      (skipFilesIn === undefined || path.resolve(currentPath) !== path.resolve(skipFilesIn)) &&
      (isOnlineChartFile(entry.name) || /\.(mbtiles|pmtiles)$/i.test(entry.name))
    ) {
      ids.add(chartIdFromFilename(entry.name));
    }
  }
  return ids;
}
