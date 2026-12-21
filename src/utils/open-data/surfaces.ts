/**
 * A set's S-100 datasets as an S-100 exchange set: each unit's S-101 cells,
 * S-102 depth surfaces (an overview and detail datasets) and S-122 marine
 * protected areas, each product from a zip of the unit's, and the
 * CATALOG.XML that lists them with each dataset's display scales, in a
 * folder named like the set. The chart loader serves it like any exchange
 * set: the cells as the chart `<folder>`, the surfaces as `<folder>-s102`,
 * the protected areas as `<folder>-s122` (docs/s101-charts.md,
 * docs/hdf5-charts.md).
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import unzipper from 'unzipper';
import { readExchangeSets } from '../s100-exchange-set.js';
import { parseUnitId, UNIT_ZOOM, unitBounds, unitId } from './tiles.js';

const CATALOG = 'CATALOG.XML';
/** Names the set that wrote the folder, so a build cut short can take it up again. */
const OWNER = '.open-data-set';
export type ExchangeProduct = 'S-101' | 'S-102' | 'S-122';
/** S-1xx datasets are named 1xx, a four-character producer code, then free text. */
const FILE_PREFIX: Record<ExchangeProduct, string> = {
  'S-101': '101ODCX',
  'S-102': '102ODCX',
  'S-122': '122ODCX'
};
const EXTENSION: Record<ExchangeProduct, string> = {
  'S-101': '000',
  'S-102': 'h5',
  'S-122': 'gml'
};
const DATASET_NAME = '1(?:01|02|22)ODCXZ\\d{1,2}-\\d{1,7}-\\d{1,7}\\.(?:000|h5|gml)';
const FILE_NAME = new RegExp(`^${DATASET_NAME}$`);
// What placing a file or the catalog leaves when it stops halfway.
const TEMPORARY = new RegExp(`^\\.(?:${DATASET_NAME}|CATALOG\\.XML)\\.tmp$`);

export function surfaceFileName(unitId: string, product: ExchangeProduct): string {
  return `${FILE_PREFIX[product]}${unitId.toUpperCase()}.${EXTENSION[product]}`;
}

/** An S-101 cell, S-102 surface or S-122 dataset as the index lists it. */
export interface ExchangeCell {
  dataset: string;
  bbox: [number, number, number, number];
  minimumDisplayScale: number;
  optimumDisplayScale: number;
  maximumDisplayScale: number;
  sha256: string;
}

export interface SurfaceSource {
  product: ExchangeProduct;
  id: string;
  /** The downloaded file: the zip of the unit's datasets of the product. */
  file: string;
  /** The datasets to take out of the zip; without them the file is one dataset over the unit. */
  cells?: readonly ExchangeCell[];
}

export interface SurfaceEntry {
  product: ExchangeProduct;
  id: string;
  /** When the unit was built (ISO 8601), if the index says. */
  built?: string;
  /** The unit's datasets of the product; an entry without them is one dataset over the unit, named like a surface. */
  cells?: readonly ExchangeCell[];
}

const decimal = (value: number): string => `<gco:Decimal>${String(value)}</gco:Decimal>`;

/** One dataset of an exchange set catalog. */
export interface CatalogDataset {
  file: string;
  /** The S-100 product, as `S-1xx`. */
  product: string;
  /** West, south, east, north in degrees. */
  bounds: [number, number, number, number];
  built?: string;
  cell?: ExchangeCell;
}

/** The files an entry puts in the exchange set. */
function datasetsOf(entry: SurfaceEntry): CatalogDataset[] {
  if (entry.cells) {
    return entry.cells.map((cell) => ({
      file: cell.dataset,
      product: entry.product,
      bounds: cell.bbox,
      built: entry.built,
      cell
    }));
  }
  const tile = parseUnitId(entry.id);
  return tile
    ? [
        {
          file: surfaceFileName(entry.id, entry.product),
          product: entry.product,
          bounds: unitBounds(tile),
          built: entry.built
        }
      ]
    : [];
}

function scalesXml(cell: ExchangeCell): string {
  return `      <S100XC:dataCoverage>
        <S100XC:maximumDisplayScale>${String(cell.maximumDisplayScale)}</S100XC:maximumDisplayScale>
        <S100XC:minimumDisplayScale>${String(cell.minimumDisplayScale)}</S100XC:minimumDisplayScale>
        <S100XC:optimumDisplayScale>${String(cell.optimumDisplayScale)}</S100XC:optimumDisplayScale>
      </S100XC:dataCoverage>
`;
}

function datasetXml(dataset: CatalogDataset): string {
  const [west, south, east, north] = dataset.bounds;
  const issueDate = /^\d{4}-\d{2}-\d{2}/.exec(dataset.built ?? '')?.[0];
  return `  <S100XC:datasetDiscoveryMetadata>
    <S100XC:S100_DatasetDiscoveryMetadata>
      <S100XC:fileName>file:/${dataset.file}</S100XC:fileName>
      <S100XC:purpose>newDataset</S100XC:purpose>
      <S100XC:notForNavigation>true</S100XC:notForNavigation>
      <S100XC:editionNumber>1</S100XC:editionNumber>
      <S100XC:updateNumber>0</S100XC:updateNumber>
${issueDate ? `      <S100XC:issueDate>${issueDate}</S100XC:issueDate>\n` : ''}${dataset.cell ? scalesXml(dataset.cell) : ''}      <S100XC:boundingBox>
        <gex:westBoundLongitude>${decimal(west)}</gex:westBoundLongitude>
        <gex:eastBoundLongitude>${decimal(east)}</gex:eastBoundLongitude>
        <gex:southBoundLatitude>${decimal(south)}</gex:southBoundLatitude>
        <gex:northBoundLatitude>${decimal(north)}</gex:northBoundLatitude>
      </S100XC:boundingBox>
      <S100XC:productSpecification><S100XC:productIdentifier>${dataset.product}</S100XC:productIdentifier></S100XC:productSpecification>
    </S100XC:S100_DatasetDiscoveryMetadata>
  </S100XC:datasetDiscoveryMetadata>`;
}

export function surfaceCatalog(entries: readonly SurfaceEntry[]): string {
  return exchangeCatalog(entries.flatMap(datasetsOf));
}

/** An exchange set's CATALOG.XML listing `datasets`, none of them for navigation. */
export function exchangeCatalog(datasets: readonly CatalogDataset[]): string {
  const listed = [...datasets]
    .sort((a, b) => a.product.localeCompare(b.product) || a.file.localeCompare(b.file))
    .map(datasetXml);
  return `<?xml version="1.0" encoding="UTF-8"?>
<S100XC:S100_ExchangeCatalogue xmlns:S100XC="http://www.iho.int/s100/xc/5.2" xmlns:gco="http://standards.iso.org/iso/19115/-3/gco/1.0" xmlns:gex="http://standards.iso.org/iso/19115/-3/gex/1.0">
${listed.join('\n')}
</S100XC:S100_ExchangeCatalogue>
`;
}

/** The id of the set that wrote the exchange set in `dir`, or null for a folder no set wrote. */
export function surfaceFolderOwner(dir: string): string | null {
  try {
    return fs.readFileSync(path.join(dir, OWNER), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** Whether set `setId` may write its exchange set into `dir`: a folder that is not there yet, or its own. */
export function surfaceFolderClaimable(dir: string, setId: string): boolean {
  return !fs.existsSync(dir) || surfaceFolderOwner(dir) === setId;
}

/**
 * Creates `dir` already marked as the set's: the marker goes into a staging
 * folder of its own beside it, which is then renamed into place, so the live
 * folder never exists without its owner. Staging folders a stopped build of
 * this set left are removed; any other folder is never touched. A rename
 * replaces nothing but an empty folder, so a folder that appears meanwhile
 * keeps its files.
 */
async function createMarkedFolder(dir: string, setId: string): Promise<void> {
  const parent = path.dirname(dir);
  const prefix = `.${path.basename(dir)}.open-data-`;
  await fs.promises.mkdir(parent, { recursive: true });
  for (const name of await fs.promises.readdir(parent)) {
    const left = path.join(parent, name);
    if (name.startsWith(prefix) && surfaceFolderOwner(left) === setId) {
      await fs.promises.rm(left, { recursive: true, force: true });
    }
  }
  const staging = await fs.promises.mkdtemp(path.join(parent, prefix));
  try {
    await fs.promises.writeFile(path.join(staging, OWNER), `${setId}\n`);
    if (fs.existsSync(dir)) {
      throw new Error(`${path.basename(dir)} appeared while its exchange set was being prepared`);
    }
    await fs.promises.rename(staging, dir);
  } catch (error) {
    await fs.promises.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

const stagingPath = (target: string): string =>
  path.join(path.dirname(target), `.${path.basename(target)}.tmp`);

/** Stages `file` beside `target` whole: a hard link where the file system allows one, else a copy. */
async function stageWhole(file: string, target: string): Promise<string> {
  const tmp = stagingPath(target);
  await fs.promises.rm(tmp, { force: true });
  try {
    await fs.promises.link(file, tmp);
  } catch {
    await fs.promises.copyFile(file, tmp);
  }
  return tmp;
}

/** Stages each dataset out of the unit's zip into `dir`, checked against the index's hash. */
async function stageCells(
  zip: string,
  cells: readonly ExchangeCell[],
  dir: string
): Promise<[string, string][]> {
  const files = new Map((await unzipper.Open.file(zip)).files.map((f) => [f.path, f]));
  const staged: [string, string][] = [];
  let tmp: string | null = null;
  try {
    for (const cell of cells) {
      const entry = files.get(cell.dataset);
      if (!entry || entry.type !== 'File') {
        throw new Error(`${path.basename(zip)} has no dataset ${cell.dataset}`);
      }
      const target = path.join(dir, cell.dataset);
      tmp = stagingPath(target);
      const hash = crypto.createHash('sha256');
      await pipeline(
        entry.stream(),
        async function* (chunks: AsyncIterable<Buffer>) {
          for await (const chunk of chunks) {
            hash.update(chunk);
            yield chunk;
          }
        },
        fs.createWriteStream(tmp)
      );
      if (hash.digest('hex') !== cell.sha256.toLowerCase()) {
        throw new Error(`${cell.dataset} in ${path.basename(zip)} does not match the index`);
      }
      staged.push([tmp, target]);
      tmp = null;
    }
  } catch (error) {
    // The datasets staged so far, and a partly written one, are this extraction's alone.
    const left = [...staged.map(([staging]) => staging), ...(tmp === null ? [] : [tmp])];
    await Promise.all(left.map((file) => fs.promises.rm(file, { force: true })));
    throw error;
  }
  return staged;
}

const DATASET_TILE = /^1(?:01|02|22)ODCXZ(\d+)-(\d+)-(\d+)\.(?:000|h5|gml)$/;

interface PublishedDataset {
  file: string;
  bounds: [number, number, number, number];
  minimumDisplayScale?: number;
  optimumDisplayScale?: number;
  maximumDisplayScale?: number;
}

const listKey = (product: ExchangeProduct, unit: string): string => `${product} ${unit}`;

/**
 * The datasets the published catalog in `dir` lists, by product and unit. Files go in before
 * the catalog names them and leave after it stops, so it names only files that
 * are there, whatever the saved set says after a build that was stopped.
 */
async function publishedDatasets(
  dir: string,
  stale: ReadonlyMap<string, ExchangeCell>
): Promise<Map<string, ExchangeCell[]>> {
  const products = await readExchangeSets(dir);
  const published: [ExchangeProduct, PublishedDataset][] = [
    ...(products?.s101?.cells ?? []).map(
      (cell) => ['S-101', { ...cell, file: cell.files[0] }] as [ExchangeProduct, PublishedDataset]
    ),
    ...(products?.datasets ?? []).flatMap((set) =>
      set.product === 'S-102' || set.product === 'S-122'
        ? set.datasets.map(
            (dataset) => [set.product, dataset] as [ExchangeProduct, PublishedDataset]
          )
        : []
    )
  ];
  const byUnit = new Map<string, ExchangeCell[]>();
  for (const [product, dataset] of published) {
    const [, z, x, y] = (DATASET_TILE.exec(dataset.file) ?? []).map(Number);
    const { minimumDisplayScale, optimumDisplayScale, maximumDisplayScale } = dataset;
    if (
      z === undefined ||
      z < UNIT_ZOOM ||
      minimumDisplayScale === undefined ||
      optimumDisplayScale === undefined ||
      maximumDisplayScale === undefined
    ) {
      continue;
    }
    const shift = z - UNIT_ZOOM;
    const key = listKey(
      product,
      unitId({ x: Math.floor(x / 2 ** shift), y: Math.floor(y / 2 ** shift) })
    );
    const list = byUnit.get(key) ?? [];
    list.push({
      dataset: dataset.file,
      bbox: dataset.bounds,
      minimumDisplayScale,
      optimumDisplayScale,
      maximumDisplayScale,
      // Only a dataset being placed is checked against its hash.
      sha256: stale.get(dataset.file)?.sha256 ?? ''
    });
    byUnit.set(key, list);
  }
  return byUnit;
}

/**
 * Brings the exchange set in `dir` to `entries`: the new and changed
 * files and the catalog are staged beside their places, then renamed
 * into them, the files first, then the files the catalog no longer lists
 * go, so the loader never sees a catalog naming a missing file. With no
 * entries the set's own files go and the folder too, if nothing else is in it.
 * Files are placed asynchronously: a copy across file systems takes a while.
 * `commit` runs after the staging, in the same turn as the renames or the
 * catalog's removal, so a build that it stops changes nothing the loader reads.
 */
export async function writeSurfaces(
  dir: string,
  setId: string,
  add: readonly SurfaceSource[],
  entries: readonly SurfaceEntry[],
  commit: () => void = () => undefined
): Promise<void> {
  if (!fs.existsSync(dir)) {
    await createMarkedFolder(dir, setId);
  } else if (surfaceFolderOwner(dir) !== setId) {
    if (entries.length === 0) {
      return;
    }
    throw new Error(`${path.basename(dir)} holds files of another set or of the user`);
  }
  let keep = new Set<string>();
  if (entries.length > 0) {
    const added = new Set(add.map((s) => listKey(s.product, s.id)));
    const stale = new Map(
      entries.flatMap((e) => e.cells ?? []).map((cell) => [cell.dataset, cell] as const)
    );
    const published = await publishedDatasets(dir, stale);
    const staged: [string, string][] = [];
    const catalog = path.join(dir, `.${CATALOG}.tmp`);
    try {
      for (const s of add) {
        if (s.cells) {
          staged.push(...(await stageCells(s.file, s.cells, dir)));
        } else {
          const target = path.join(dir, surfaceFileName(s.id, s.product));
          staged.push([await stageWhole(s.file, target), target]);
        }
      }
      // A unit kept from an earlier build is listed as the published catalog has it:
      // a build stopped after its catalog went in but before the set was saved
      // leaves a list naming the datasets that catalog replaced.
      const placed = new Set(staged.map(([, target]) => path.basename(target)));
      const present = (file: string): boolean =>
        placed.has(file) || fs.existsSync(path.join(dir, file));
      const listed = entries.map((e) => {
        const key = listKey(e.product, e.id);
        if (!e.cells || added.has(key)) {
          return e;
        }
        const cells = published.get(key) ?? e.cells;
        return { ...e, cells: cells.filter((cell) => present(cell.dataset)) };
      });
      keep = new Set(listed.flatMap(datasetsOf).map((d) => d.file));
      await fs.promises.writeFile(catalog, surfaceCatalog(listed));
    } catch (error) {
      await Promise.all(
        [...staged.map(([tmp]) => tmp), catalog].map((file) =>
          fs.promises.rm(file, { force: true })
        )
      );
      throw error;
    }
    staged.push([catalog, path.join(dir, CATALOG)]);
    commit();
    for (const [tmp, target] of staged) {
      fs.renameSync(tmp, target);
    }
  } else {
    commit();
    fs.rmSync(path.join(dir, CATALOG), { force: true });
  }
  for (const name of await fs.promises.readdir(dir)) {
    if ((FILE_NAME.test(name) && !keep.has(name)) || TEMPORARY.test(name)) {
      await fs.promises.rm(path.join(dir, name), { force: true });
    }
  }
  if (entries.length === 0) {
    await fs.promises.rm(path.join(dir, OWNER), { force: true });
    if ((await fs.promises.readdir(dir)).length === 0) {
      await fs.promises.rmdir(dir);
    }
  }
}

/** Removes the exchange set's own files from `dir`, and the folder if nothing else is in it. */
export async function removeSurfaces(dir: string, setId: string): Promise<void> {
  if (fs.existsSync(dir)) {
    await writeSurfaces(dir, setId, [], []);
  }
}
