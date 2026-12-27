/**
 * S-100 exchange sets uploaded as a ZIP. A set is a folder, not a file: its
 * CATALOG.XML names every dataset by its path in the set, so the set is
 * extracted with its layout kept, into a folder of its own, and checked
 * before it reaches the chart library.
 */

import fs from 'node:fs';
import path from 'node:path';
import unzipper from 'unzipper';
import { catalogFiles, isSetRootFolder, readExchangeSets } from './s100-exchange-set.js';
import { directoryToMapInfo } from '../charts-loader.js';
import { CONVERSION_MAX_ENTRIES, extractZipEntries, freeSpace } from './zip-extract.js';

/** A set the user can fix: the message says what is wrong. */
export class S100ImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'S100ImportError';
  }
}

const CATALOG_NAME = /^catalog\.xml$/i;
/**
 * Dataset files by their S-100 names. An S-101 cell shares `.000` with an
 * S-57 cell, whose name is always eight characters before it; S-101 names
 * are longer.
 */
const S101_CELL = /^101[A-Z0-9]{4}[A-Z0-9_-]{2,}\.\d{3}$/i;
const S100_DATASET = /^1(02|04|11)[A-Z0-9]{4}[A-Z0-9_-]*\.h5$|^122[A-Z0-9]{4}[A-Z0-9_-]*\.gml$/i;
const MISSING_SHOWN = 3;

/**
 * Entries that are no part of a set: macOS metadata, AppleDouble companions,
 * and paths that would leave the folder they are extracted into.
 */
const isJunk = (entryPath: string): boolean =>
  entryPath.startsWith('/') ||
  /^[A-Za-z]:/.test(entryPath) ||
  entryPath
    .split('/')
    .some((part) => part === '__MACOSX' || part === '..' || part.startsWith('._'));

export interface S100ArchiveContents {
  /** The folder of each set in the archive, '' for its top: the one holding CATALOG.XML or its S100_ROOT. */
  sets: string[];
  /** Whether the archive holds S-100 dataset files that no set's catalog folder holds. */
  datasetsWithoutCatalog: boolean;
}

/** Entry paths of an archive's files, with `/` separators, junk left out. */
async function archiveFiles(zipPath: string): Promise<string[]> {
  const directory = await unzipper.Open.file(zipPath);
  return directory.files
    .filter((f) => f.type === 'File')
    .map((f) => f.path.replace(/\\/g, '/'))
    .filter((p) => !isJunk(p));
}

/** The folder of `folders` that holds `entryPath`, by its ancestors, or undefined. */
function holder(entryPath: string, folders: Set<string>): string | undefined {
  if (folders.has('')) {
    return '';
  }
  for (
    let dir = path.posix.dirname(entryPath), parent = path.posix.dirname(dir);
    dir !== '.' && dir !== parent;
    dir = parent, parent = path.posix.dirname(dir)
  ) {
    if (folders.has(dir)) {
      return dir;
    }
  }
  return undefined;
}

/** What S-100 an archive holds, read from its directory without extracting it. */
export async function s100ArchiveContents(zipPath: string): Promise<S100ArchiveContents> {
  const files = await archiveFiles(zipPath);
  const folders = new Set(
    files
      .filter((p) => CATALOG_NAME.test(path.posix.basename(p)))
      .map((p) => {
        const dir = path.posix.dirname(p);
        const set = isSetRootFolder(path.posix.basename(dir)) ? path.posix.dirname(dir) : dir;
        return set === '.' ? '' : set;
      })
  );
  // A catalog inside another set's folder is that set's business, not a set of its own.
  const sets = [...folders].filter((f) => f === '' || holder(f, folders) === undefined).sort();
  const outermost = new Set(sets);
  const datasetsWithoutCatalog = files.some((p) => {
    const name = path.posix.basename(p);
    return (S101_CELL.test(name) || S100_DATASET.test(name)) && holder(p, outermost) === undefined;
  });
  return { sets, datasetsWithoutCatalog };
}

/** A folder name from a set's folder in the archive or the archive's own name. */
export function setFolderName(name: string): string {
  const cleaned = name
    .replace(/\.zip$/i, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 100)
    .trim();
  // The loader passes over node_modules, as it does dot folders.
  return cleaned === '' || isSetRootFolder(cleaned) || cleaned === 'node_modules'
    ? 'S-100'
    : cleaned;
}

export interface ExtractedSet {
  /** The folder the set gets in the chart library. */
  name: string;
  /** Where it was extracted. */
  dir: string;
}

/**
 * Extract each set into a folder of its own in `destDir`, keeping its
 * layout, and check it: its catalog must list at least one dataset this
 * plugin serves, and the archive must hold every file the catalog lists.
 * Throws an {@link S100ImportError} for a set that fails.
 */
export async function extractS100Sets(
  zipPath: string,
  sets: string[],
  archiveName: string,
  destDir: string
): Promise<{ sets: ExtractedSet[]; skipped: number }> {
  const used = new Set<string>();
  const byFolder = new Map<string, string>();
  const named = sets.map((folder) => {
    const base = setFolderName(folder === '' ? archiveName : path.posix.basename(folder));
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) {
      name = `${base}-${String(n)}`;
    }
    used.add(name.toLowerCase());
    byFolder.set(folder, name);
    return { folder, name };
  });
  const setFolders = new Set(byFolder.keys());

  fs.mkdirSync(destDir, { recursive: true });
  const written = await extractZipEntries(
    zipPath,
    destDir,
    (entryPath) => {
      if (isJunk(entryPath)) {
        return null;
      }
      const folder = holder(entryPath, setFolders);
      const name = folder === undefined ? undefined : byFolder.get(folder);
      if (folder === undefined || name === undefined) {
        return null;
      }
      const relative = folder === '' ? entryPath : entryPath.slice(folder.length + 1);
      return path.posix.join(name, relative);
    },
    { ...freeSpace(destDir), maxEntries: CONVERSION_MAX_ENTRIES }
  );
  const skipped = (await archiveFiles(zipPath)).length - written.length;

  const extracted: ExtractedSet[] = [];
  for (const { name } of named) {
    const dir = path.join(destDir, name);
    await checkSet(dir, name);
    extracted.push({ name, dir });
  }
  return { sets: extracted, skipped };
}

async function checkSet(dir: string, name: string): Promise<void> {
  const listed = (await catalogFiles(dir)) ?? [];
  const missing = listed.filter((file) => !isFile(file)).map((file) => path.basename(file));
  if (missing.length > 0) {
    const shown = missing.slice(0, MISSING_SHOWN).join(', ');
    const more =
      missing.length > MISSING_SHOWN ? ` and ${String(missing.length - MISSING_SHOWN)} more` : '';
    throw new S100ImportError(
      `The CATALOG.XML of "${name}" lists files the archive does not hold: ${shown}${more}`
    );
  }
  if (!(await readExchangeSets(dir))) {
    throw new S100ImportError(
      `The CATALOG.XML of "${name}" lists no S-101, S-102, S-104, S-111 or S-122 dataset with a standard file name and a bounding box`
    );
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Every exchange set folder in the chart library, enabled or not: the loader
 * names each set's charts after its folder, so two sets of one name collide.
 */
export async function exchangeSetDirs(dir: string, inSet = false): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs: string[] = [];
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      entry.name.startsWith('.') ||
      entry.name === 'node_modules' ||
      (inSet && isSetRootFolder(entry.name))
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if ((await directoryToMapInfo(full, entry.name)) !== null) {
      continue;
    }
    const products = await readExchangeSets(full);
    if (products) {
      dirs.push(full);
    }
    // The loader reads no charts inside an S-101 set's folder, only beside a dataset-only set's catalog.
    if (!products?.s101) {
      dirs.push(...(await exchangeSetDirs(full, products !== null)));
    }
  }
  return dirs;
}

/**
 * The name a set gets in `targetDir`: its own, unless a chart id in the
 * library has it (`takenIds`, or the folder of another exchange set in
 * `setDirs`) or something there that is no exchange set does, then the
 * first free `<name>-2`, `<name>-3`, … An exchange set of the same name
 * there is replaced, as an uploaded chart file replaces its namesake.
 */
export async function setNameIn(
  targetDir: string,
  name: string,
  takenIds: Set<string>,
  setDirs: string[]
): Promise<string> {
  const taken = new Set([...takenIds].map((id) => id.toLowerCase()));
  const free = async (candidate: string): Promise<boolean> => {
    const here = path.resolve(targetDir, candidate);
    const lower = candidate.toLowerCase();
    if (
      taken.has(lower) ||
      setDirs.some(
        (dir) => path.resolve(dir) !== here && path.basename(dir).toLowerCase() === lower
      )
    ) {
      return false;
    }
    return !fs.existsSync(here) || (await readExchangeSets(here)) !== null;
  };
  let candidate = name;
  for (let n = 2; !(await free(candidate)); n++) {
    candidate = `${name}-${String(n)}`;
  }
  return candidate;
}

/** A set moved into place, its replaced namesake kept until the batch is done. */
export interface PromotedSet {
  /** Drop the replaced set: the move stands. */
  commit(): Promise<void>;
  /** Put the replaced set back, or remove the new one where it replaced none. */
  rollback(): Promise<void>;
}

const hiddenBeside = (targetDir: string, name: string, what: string): string =>
  // A dot folder: the loader skips it while it waits.
  path.join(
    targetDir,
    `.${name}.${what}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`
  );

/**
 * Move an extracted set into `targetDir` as `name`. Across file systems it
 * is copied beside its place first, so the set under its name is never
 * partly written. A set there of that name is set aside, not removed, until
 * {@link PromotedSet.commit}.
 */
export async function promoteSet(
  from: string,
  targetDir: string,
  name: string
): Promise<PromotedSet> {
  await fs.promises.mkdir(targetDir, { recursive: true });
  const live = path.join(targetDir, name);
  const source = hiddenBeside(targetDir, name, 'incoming');
  try {
    await fs.promises.rename(from, source);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') {
      throw err;
    }
    try {
      await fs.promises.cp(from, source, { recursive: true });
    } catch (copyErr) {
      await fs.promises.rm(source, { recursive: true, force: true });
      throw copyErr;
    }
  }
  const backup = hiddenBeside(targetDir, name, 'replaced');
  const replacing = fs.existsSync(live);
  let setAside = false;
  try {
    if (replacing) {
      await fs.promises.rename(live, backup);
      setAside = true;
    }
    await fs.promises.rename(source, live);
  } catch (err) {
    await fs.promises.rm(source, { recursive: true, force: true });
    if (setAside) {
      await fs.promises.rename(backup, live);
    }
    throw err;
  }
  return {
    commit: async () => {
      if (replacing) {
        try {
          await fs.promises.rm(backup, { recursive: true, force: true });
        } catch (err) {
          console.warn(
            `[charts-provider] could not remove the replaced set ${backup}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
    },
    rollback: async () => {
      await fs.promises.rm(live, { recursive: true, force: true });
      if (replacing) {
        await fs.promises.rename(backup, live);
      }
    }
  };
}
