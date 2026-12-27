/**
 * S-100 exchange sets (S-100 Part 17): a folder with a CATALOG.XML that
 * lists every dataset in it with its bounding box, display scales, edition
 * and update. The S-101 ENC cells of a set are served as one chart, and the
 * datasets of each other product (S-102 depths, S-104 water levels, S-111
 * surface currents in HDF5, S-122 marine protected areas in GML) as one more
 * each: the plotter reads the list and the files themselves, as delivered,
 * and draws them (the s-100 library).
 * Nothing is converted.
 */

import type { S100Runtime } from './s100-runtime.js';
import { readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseStringPromise, processors } from 'xml2js';

export const S101_PRODUCT = 'S-101';
/** The products served as datasets, each as a chart of its own, by the encoding of their files. */
export const HDF5_PRODUCTS = ['S-102', 'S-104', 'S-111'] as const;
export const GML_PRODUCTS = ['S-122'] as const;
export const DATASET_PRODUCTS = [...HDF5_PRODUCTS, ...GML_PRODUCTS] as const;
export type DatasetProduct = (typeof DATASET_PRODUCTS)[number];
export type DatasetEncoding = 'hdf5' | 'gml';
const CATALOG_NAME = /^catalog\.xml$/i;
/** Part 17 puts the catalog in S100_ROOT; a set copied without that folder has it at the top. */
const ROOT_NAME = /^s100_root$/i;
const S101_FILE = /^101[A-Z0-9]{4}[A-Z0-9_-]*\.(\d{3})$/i;
export const encodingOf = (product: DatasetProduct): DatasetEncoding =>
  (GML_PRODUCTS as readonly string[]).includes(product) ? 'gml' : 'hdf5';
/** S-1xx datasets are named 1xx, a four-character producer code, then free text. */
const datasetFile = (product: DatasetProduct): RegExp =>
  new RegExp(
    `^${product.slice(2)}[A-Z0-9]{4}[A-Z0-9_-]*\\.${encodingOf(product) === 'gml' ? 'gml' : 'h5'}$`,
    'i'
  );

export interface S101Cell {
  /** The cell name without extension, e.g. 101CA00P468N0712W. */
  name: string;
  edition: number;
  /** The last update the set holds for this edition, 0 for none. */
  update: number;
  issueDate?: string;
  /** [west, south, east, north] in degrees. */
  bounds: [number, number, number, number];
  optimumDisplayScale?: number;
  maximumDisplayScale?: number;
  minimumDisplayScale?: number;
  navigationPurpose?: string;
  notForNavigation: boolean;
  /** The base cell, then its updates in order, as file names (unique in a set). */
  files: string[];
}

export interface S101ExchangeSet {
  /** The set's folder: the one holding CATALOG.XML or its S100_ROOT. */
  root: string;
  cells: S101Cell[];
  /** File name to its absolute path, for every file the cells list. */
  paths: Map<string, string>;
}

/** What an S-101 chart's URL answers: its cells, `files` as URLs relative to it, to fetch in order. */
export interface S101CellList {
  product: typeof S101_PRODUCT;
  /** The portrayal catalogue's URL, relative to the list's. */
  catalogue: string;
  /** The library modules to draw with, where the installed library has them. */
  runtime?: S100Runtime;
  cells: S101Cell[];
}

export interface S100Dataset {
  /** The dataset name without extension, e.g. 102CA0064682N07116W. */
  name: string;
  edition: number;
  update: number;
  issueDate?: string;
  /** [west, south, east, north] in degrees. */
  bounds: [number, number, number, number];
  optimumDisplayScale?: number;
  maximumDisplayScale?: number;
  minimumDisplayScale?: number;
  notForNavigation: boolean;
  /** The first and last instant the dataset covers (ISO 8601), where the catalog gives them. */
  temporalExtent?: { begin: string; end: string };
  /** The dataset file's name (unique in a set). */
  file: string;
}

export interface DatasetExchangeSet {
  product: DatasetProduct;
  /** The set's folder: the one holding CATALOG.XML or its S100_ROOT. */
  root: string;
  datasets: S100Dataset[];
  /** File name to its absolute path, for every file the datasets list. */
  paths: Map<string, string>;
  /** Forecasts (S-104, S-111): every instant the dataset files hold, oldest first. */
  instants?: string[];
}

/** What a dataset product's chart URL answers: its datasets, `file` as a URL relative to it. */
export interface DatasetList {
  product: DatasetProduct;
  /** The portrayal catalogue's URL, relative to the list's. */
  catalogue: string;
  /** The library modules to draw with, where the installed library has them. */
  runtime?: S100Runtime;
  datasets: S100Dataset[];
}

/** The products of one exchange set this plugin serves: S-101 if it has cells, each other product it has datasets of. */
export interface ExchangeSetProducts {
  s101: S101ExchangeSet | null;
  datasets: DatasetExchangeSet[];
}

type XmlNode = Record<string, unknown>;

function child(node: XmlNode | undefined, name: string): XmlNode | undefined {
  const value = (node?.[name] as unknown[] | undefined)?.[0];
  return value !== null && typeof value === 'object' ? (value as XmlNode) : undefined;
}

function children(node: XmlNode | undefined, name: string): XmlNode[] {
  const value = node?.[name];
  return Array.isArray(value)
    ? value.filter((v): v is XmlNode => v !== null && typeof v === 'object')
    : [];
}

/** The text of an element, also when xml2js wrapped it as `{ _: text }` for its attributes. */
function text(node: XmlNode | undefined, name: string): string {
  const value = (node?.[name] as unknown[] | undefined)?.[0];
  if (typeof value === 'string') {
    return value.trim();
  }
  const inner = (value as XmlNode | undefined)?._;
  return typeof inner === 'string' ? inner.trim() : '';
}

/** A gco:Decimal or gco:Integer wrapped value, or a plain one. */
function numberIn(node: XmlNode | undefined, name: string): number | undefined {
  const el = child(node, name);
  const raw = el ? text(el, 'Decimal') || text(el, 'Integer') : text(node, name);
  if (raw === '') {
    return undefined;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

interface DatasetEntry {
  file: string;
  relative: string;
  /** The catalog's product identifier, '' where it gives none. */
  product: string;
  edition: number;
  update: number;
  issueDate: string;
  bounds?: [number, number, number, number];
  optimum?: number;
  maximum?: number;
  minimum?: number;
  navigationPurpose: string;
  notForNavigation: boolean;
  temporalExtent?: { begin: string; end: string };
}

/** `file:/S-101/...` (or a bare relative path) as a path inside the set, or null if it leaves it. */
function relativeDatasetPath(fileName: string): string | null {
  const stripped = fileName.replace(/^file:/i, '').replace(/^\/+/, '');
  const normalised = path.posix.normalize(stripped.replace(/\\/g, '/'));
  if (normalised === '' || normalised.startsWith('..') || path.posix.isAbsolute(normalised)) {
    return null;
  }
  return normalised;
}

function datasetEntry(meta: XmlNode): DatasetEntry | null {
  const relative = relativeDatasetPath(text(meta, 'fileName'));
  if (!relative) {
    return null;
  }
  const box = child(meta, 'boundingBox');
  const west = numberIn(box, 'westBoundLongitude');
  const east = numberIn(box, 'eastBoundLongitude');
  const south = numberIn(box, 'southBoundLatitude');
  const north = numberIn(box, 'northBoundLatitude');
  const coverage = child(meta, 'dataCoverage');
  const edition = Number(text(meta, 'editionNumber'));
  const temporal = child(meta, 'temporalExtent');
  const begin = text(temporal, 'timeInstantBegin');
  const end = text(temporal, 'timeInstantEnd');
  return {
    file: path.posix.basename(relative),
    relative,
    product: text(child(meta, 'productSpecification'), 'productIdentifier'),
    edition: Number.isInteger(edition) ? edition : 0,
    update: Number(text(meta, 'updateNumber')) || 0,
    issueDate: text(meta, 'issueDate'),
    bounds:
      west !== undefined && south !== undefined && east !== undefined && north !== undefined
        ? [west, south, east, north]
        : undefined,
    optimum: numberIn(coverage, 'optimumDisplayScale'),
    maximum: numberIn(coverage, 'maximumDisplayScale'),
    minimum: numberIn(coverage, 'minimumDisplayScale'),
    navigationPurpose: text(meta, 'navigationPurpose'),
    notForNavigation: text(meta, 'notForNavigation') === 'true',
    ...(isInstant(begin) && isInstant(end) && Date.parse(begin) <= Date.parse(end)
      ? {
          temporalExtent: { begin: new Date(begin).toISOString(), end: new Date(end).toISOString() }
        }
      : {})
  };
}

function isInstant(value: string): boolean {
  return value !== '' && !Number.isNaN(Date.parse(value));
}

/**
 * The cells of a set: per cell name, its newest edition's base cell and the
 * updates after it, in order. A cell whose base cell is missing, or whose
 * updates leave a gap, is left out: an ECDIS would not load it either. The
 * newest entry gives the cell's update and issue date; its base, which
 * alone carries them in every catalog seen, its bounds and scales.
 */
/** Whether an entry is a file of `product`: by its name, and by the catalog's product where it gives one. */
const isProduct = (e: DatasetEntry, product: string, file: RegExp): boolean =>
  file.test(e.file) && (e.product === '' || e.product === product);

/** Entries grouped by dataset name: the file name without its extension. */
function byName(entries: DatasetEntry[]): Map<string, DatasetEntry[]> {
  const groups = new Map<string, DatasetEntry[]>();
  for (const e of entries) {
    const name = e.file.replace(/\.[^.]+$/, '');
    groups.set(name, [...(groups.get(name) ?? []), e]);
  }
  return groups;
}

const extension = (e: DatasetEntry): number => Number(S101_FILE.exec(e.file)?.[1]);

function cellsOf(entries: DatasetEntry[]): { cells: S101Cell[]; files: Map<string, string> } {
  const cells: S101Cell[] = [];
  const files = new Map<string, string>();
  for (const [name, list] of byName(entries)) {
    const edition = Math.max(...list.map((e) => e.edition));
    const ofEdition = list.filter((e) => e.edition === edition);
    const base = ofEdition.find((e) => extension(e) === 0);
    if (!base?.bounds) {
      continue;
    }
    const updates = ofEdition
      .filter((e) => extension(e) > 0 && e.update > base.update)
      .sort((a, b) => a.update - b.update);
    const chain = [base];
    for (const u of updates) {
      if (u.update !== chain[chain.length - 1].update + 1) {
        break;
      }
      chain.push(u);
    }
    const last = chain[chain.length - 1];
    cells.push({
      name,
      edition,
      update: last.update,
      ...(last.issueDate ? { issueDate: last.issueDate } : {}),
      bounds: base.bounds,
      ...(base.optimum !== undefined ? { optimumDisplayScale: base.optimum } : {}),
      ...(base.maximum !== undefined ? { maximumDisplayScale: base.maximum } : {}),
      ...(base.minimum !== undefined ? { minimumDisplayScale: base.minimum } : {}),
      ...(base.navigationPurpose ? { navigationPurpose: base.navigationPurpose } : {}),
      notForNavigation: base.notForNavigation,
      files: chain.map((e) => e.file)
    });
    for (const e of chain) {
      files.set(e.file, e.relative);
    }
  }
  cells.sort((a, b) => a.name.localeCompare(b.name));
  return { cells, files };
}

/**
 * The datasets of a product other than S-101: per dataset name, its newest edition
 * and update. Each is whole; a newer one replaces it, never amends it. A
 * dataset without a bounding box is left out.
 */
function datasetsOf(entries: DatasetEntry[]): {
  datasets: S100Dataset[];
  files: Map<string, string>;
} {
  const datasets: S100Dataset[] = [];
  const files = new Map<string, string>();
  for (const [name, list] of byName(entries)) {
    const newest = list.reduce((a, b) =>
      b.edition > a.edition || (b.edition === a.edition && b.update > a.update) ? b : a
    );
    if (!newest.bounds) {
      continue;
    }
    datasets.push({
      name,
      edition: newest.edition,
      update: newest.update,
      ...(newest.issueDate ? { issueDate: newest.issueDate } : {}),
      bounds: newest.bounds,
      ...(newest.optimum !== undefined ? { optimumDisplayScale: newest.optimum } : {}),
      ...(newest.maximum !== undefined ? { maximumDisplayScale: newest.maximum } : {}),
      ...(newest.minimum !== undefined ? { minimumDisplayScale: newest.minimum } : {}),
      notForNavigation: newest.notForNavigation,
      ...(newest.temporalExtent ? { temporalExtent: newest.temporalExtent } : {}),
      file: newest.file
    });
    files.set(newest.file, newest.relative);
  }
  datasets.sort((a, b) => a.name.localeCompare(b.name));
  return { datasets, files };
}

/** File names to their absolute paths in the catalog's folder. */
function absolutePaths(catalogDir: string, files: Map<string, string>): Map<string, string> {
  const paths = new Map<string, string>();
  for (const [file, relative] of files) {
    paths.set(file, path.join(catalogDir, ...relative.split('/')));
  }
  return paths;
}

/** Whether a folder in a set's folder is the set's S100_ROOT, where its catalog may be. */
export function isSetRootFolder(name: string): boolean {
  return ROOT_NAME.test(name);
}

/** The CATALOG.XML of the exchange set in `dir`, in it or in its S100_ROOT, or null. */
function exchangeSetCatalog(dir: string): string | null {
  const find = (folder: string, name: RegExp): string | undefined => {
    try {
      return readdirSync(folder).find((entry) => name.test(entry));
    } catch {
      return undefined;
    }
  };
  const top = find(dir, CATALOG_NAME);
  if (top) {
    return path.join(dir, top);
  }
  const root = find(dir, ROOT_NAME);
  const catalog = root ? find(path.join(dir, root), CATALOG_NAME) : undefined;
  return root && catalog ? path.join(dir, root, catalog) : null;
}

/** Whether `dir` holds an exchange set: a CATALOG.XML in it or in its S100_ROOT. */
export function hasExchangeSetCatalog(dir: string): boolean {
  return exchangeSetCatalog(dir) !== null;
}

/** The dataset entries of the exchange set in `dir` and the catalog's folder, or null without a readable catalog. */
async function catalogEntries(
  dir: string
): Promise<{ catalogDir: string; entries: DatasetEntry[] } | null> {
  const catalog = exchangeSetCatalog(dir);
  if (!catalog) {
    return null;
  }
  let doc: XmlNode | null;
  try {
    // An empty document parses to null.
    doc = (await parseStringPromise(await fs.readFile(catalog, 'utf8'), {
      tagNameProcessors: [processors.stripPrefix]
    })) as XmlNode | null;
  } catch {
    return null;
  }
  // xml2js gives the root element itself, not in an array as it does every other.
  const root = doc?.S100_ExchangeCatalogue as XmlNode | undefined;
  if (!root) {
    return null;
  }
  const entries = children(root, 'datasetDiscoveryMetadata')
    .flatMap((wrapper) => children(wrapper, 'S100_DatasetDiscoveryMetadata'))
    .map(datasetEntry)
    .filter((e): e is DatasetEntry => e !== null);
  return { catalogDir: path.dirname(catalog), entries };
}

/**
 * Every file the catalog of the exchange set in `dir` lists, as a path,
 * served or not; null without a readable S-100 exchange catalogue.
 */
export async function catalogFiles(dir: string): Promise<string[] | null> {
  const read = await catalogEntries(dir);
  return read
    ? read.entries.map((e) => path.join(read.catalogDir, ...e.relative.split('/')))
    : null;
}

/** The S-101 and other products' parts of the exchange set in `dir` (see `exchangeSetCatalog`), or null if it has none. */
export async function readExchangeSets(dir: string): Promise<ExchangeSetProducts | null> {
  const read = await catalogEntries(dir);
  if (!read) {
    return null;
  }
  const { catalogDir, entries } = read;
  const { cells, files: cellFiles } = cellsOf(
    entries.filter((e) => isProduct(e, S101_PRODUCT, S101_FILE))
  );
  const s101 = cells.length
    ? { root: dir, cells, paths: absolutePaths(catalogDir, cellFiles) }
    : null;
  const datasetSets = DATASET_PRODUCTS.flatMap((product) => {
    const { datasets, files } = datasetsOf(
      entries.filter((e) => isProduct(e, product, datasetFile(product)))
    );
    return datasets.length
      ? [{ product, root: dir, datasets, paths: absolutePaths(catalogDir, files) }]
      : [];
  });
  return s101 || datasetSets.length ? { s101, datasets: datasetSets } : null;
}

/** The S-101 part of the exchange set in `dir` (see `exchangeSetCatalog`), or null if it has none. */
export async function readExchangeSet(dir: string): Promise<S101ExchangeSet | null> {
  return (await readExchangeSets(dir))?.s101 ?? null;
}

/**
 * [west, south, east, north] around every cell or dataset. One crossing the
 * antimeridian (west > east) widens the set to every longitude, which
 * never leaves a cell outside it.
 */
export function setBounds(
  cells: { bounds: [number, number, number, number] }[]
): [number, number, number, number] {
  const box = cells.reduce<[number, number, number, number]>(
    (b, c) => [
      Math.min(b[0], c.bounds[0]),
      Math.min(b[1], c.bounds[1]),
      Math.max(b[2], c.bounds[2]),
      Math.max(b[3], c.bounds[3])
    ],
    [180, 90, -180, -90]
  );
  return cells.some((c) => c.bounds[0] > c.bounds[2]) ? [-180, box[1], 180, box[3]] : box;
}
