/**
 * A set's S-102 depth surfaces as an S-100 exchange set: one HDF5 file per
 * unit and the CATALOG.XML that lists them, in a folder beside the set's
 * chart. The chart loader serves it like any exchange set, as the chart
 * `<folder>-s102` (docs/hdf5-charts.md).
 */

import fs from 'fs';
import path from 'path';
import { parseUnitId, unitBounds } from './tiles.js';

const CATALOG = 'CATALOG.XML';
/** Names the set that wrote the folder, so a build cut short can take it up again. */
const OWNER = '.open-data-set';
/** S-102 datasets are named 102, a four-character producer code, then free text. */
const FILE_PREFIX = '102ODCX';
const FILE_NAME = /^102ODCX(Z9-\d{1,3}-\d{1,3})\.h5$/;
// What placing a surface or the catalog leaves when it stops halfway.
const TEMPORARY = /^\.(102ODCXZ9-\d{1,3}-\d{1,3}\.h5|CATALOG\.XML)\.tmp$/;

export function surfaceFileName(unitId: string): string {
  return `${FILE_PREFIX}${unitId.toUpperCase()}.h5`;
}

export interface SurfaceSource {
  id: string;
  /** The downloaded surface. */
  file: string;
}

export interface SurfaceEntry {
  id: string;
  /** When the unit was built (ISO 8601), if the index says. */
  built?: string;
}

const decimal = (value: number): string => `<gco:Decimal>${String(value)}</gco:Decimal>`;

function datasetXml(entry: SurfaceEntry): string | null {
  const tile = parseUnitId(entry.id);
  if (!tile) {
    return null;
  }
  const [west, south, east, north] = unitBounds(tile);
  const issueDate = /^\d{4}-\d{2}-\d{2}/.exec(entry.built ?? '')?.[0];
  return `  <S100XC:datasetDiscoveryMetadata>
    <S100XC:S100_DatasetDiscoveryMetadata>
      <S100XC:fileName>file:/${surfaceFileName(entry.id)}</S100XC:fileName>
      <S100XC:purpose>newDataset</S100XC:purpose>
      <S100XC:notForNavigation>true</S100XC:notForNavigation>
      <S100XC:editionNumber>1</S100XC:editionNumber>
      <S100XC:updateNumber>0</S100XC:updateNumber>
${issueDate ? `      <S100XC:issueDate>${issueDate}</S100XC:issueDate>\n` : ''}      <S100XC:boundingBox>
        <gex:westBoundLongitude>${decimal(west)}</gex:westBoundLongitude>
        <gex:eastBoundLongitude>${decimal(east)}</gex:eastBoundLongitude>
        <gex:southBoundLatitude>${decimal(south)}</gex:southBoundLatitude>
        <gex:northBoundLatitude>${decimal(north)}</gex:northBoundLatitude>
      </S100XC:boundingBox>
      <S100XC:productSpecification><S100XC:productIdentifier>S-102</S100XC:productIdentifier></S100XC:productSpecification>
    </S100XC:S100_DatasetDiscoveryMetadata>
  </S100XC:datasetDiscoveryMetadata>`;
}

export function surfaceCatalog(entries: readonly SurfaceEntry[]): string {
  const datasets = [...entries]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(datasetXml)
    .filter((x) => x !== null);
  return `<?xml version="1.0" encoding="UTF-8"?>
<S100XC:S100_ExchangeCatalogue xmlns:S100XC="http://www.iho.int/s100/xc/5.2" xmlns:gco="http://standards.iso.org/iso/19115/-3/gco/1.0" xmlns:gex="http://standards.iso.org/iso/19115/-3/gex/1.0">
${datasets.join('\n')}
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

/** Whether set `setId` may write its surfaces into `dir`: a folder that is not there yet, or its own. */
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
      throw new Error(`${path.basename(dir)} appeared while its surfaces were being prepared`);
    }
    await fs.promises.rename(staging, dir);
  } catch (error) {
    await fs.promises.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

/** Stages `file` beside `target` whole: a hard link where the file system allows one, else a copy. */
async function stageWhole(file: string, target: string): Promise<string> {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.tmp`);
  await fs.promises.rm(tmp, { force: true });
  try {
    await fs.promises.link(file, tmp);
  } catch {
    await fs.promises.copyFile(file, tmp);
  }
  return tmp;
}

/**
 * Brings the exchange set in `dir` to `entries`: the new and changed
 * surfaces and the catalog are staged beside their places, then renamed
 * into them, surfaces first, then the files the catalog no longer lists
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
  const keep = new Set(entries.map((e) => surfaceFileName(e.id)));
  if (entries.length > 0) {
    const staged: [string, string][] = [];
    for (const s of add) {
      const target = path.join(dir, surfaceFileName(s.id));
      staged.push([await stageWhole(s.file, target), target]);
    }
    const catalog = path.join(dir, `.${CATALOG}.tmp`);
    await fs.promises.writeFile(catalog, surfaceCatalog(entries));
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
