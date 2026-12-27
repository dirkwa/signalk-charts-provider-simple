/**
 * S-100 exchange sets uploaded as a ZIP. A set is a folder, not a file: its
 * CATALOG.XML names every dataset by its path in the set, so the set is
 * extracted with its layout kept, into a folder of its own, and checked
 * before it reaches the chart library.
 */

import fs from 'node:fs';
import path from 'node:path';
import unzipper from 'unzipper';
import { hasExchangeSetCatalog, isSetRootFolder, readExchangeSets } from './s100-exchange-set.js';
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

/** Archive junk that is no part of a set: macOS metadata and AppleDouble companions. */
const isJunk = (entryPath: string): boolean =>
  entryPath.split('/').some((part) => part === '__MACOSX' || part.startsWith('._'));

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

const within = (entryPath: string, folder: string): boolean =>
  folder === '' || entryPath.startsWith(`${folder}/`);

/** What S-100 an archive holds, read from its directory without extracting it. */
export async function s100ArchiveContents(zipPath: string): Promise<S100ArchiveContents> {
  const files = await archiveFiles(zipPath);
  const folders = files
    .filter((p) => CATALOG_NAME.test(path.posix.basename(p)))
    .map((p) => {
      const dir = path.posix.dirname(p);
      const set = isSetRootFolder(path.posix.basename(dir)) ? path.posix.dirname(dir) : dir;
      return set === '.' ? '' : set;
    });
  // A catalog inside another set's folder is that set's business, not a set of its own.
  const sets = [...new Set(folders)]
    .filter((f, _, all) => !all.some((other) => other !== f && within(f, other)))
    .sort();
  const datasetsWithoutCatalog = files.some((p) => {
    const name = path.posix.basename(p);
    return (S101_CELL.test(name) || S100_DATASET.test(name)) && !sets.some((set) => within(p, set));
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
  return cleaned === '' || isSetRootFolder(cleaned) ? 'S-100' : cleaned;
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
  const named = sets.map((folder) => {
    const base = setFolderName(folder === '' ? archiveName : path.posix.basename(folder));
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) {
      name = `${base}-${String(n)}`;
    }
    used.add(name.toLowerCase());
    return { folder, name };
  });

  fs.mkdirSync(destDir, { recursive: true });
  const written = await extractZipEntries(
    zipPath,
    destDir,
    (entryPath) => {
      if (isJunk(entryPath)) {
        return null;
      }
      const set = named.find((s) => within(entryPath, s.folder));
      if (!set) {
        return null;
      }
      const relative = set.folder === '' ? entryPath : entryPath.slice(set.folder.length + 1);
      return path.posix.join(set.name, relative);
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
  const products = await readExchangeSets(dir);
  if (!products) {
    throw new S100ImportError(
      `The CATALOG.XML of "${name}" lists no S-101, S-102, S-104, S-111 or S-122 dataset with a standard file name and a bounding box`
    );
  }
  const listed = [
    ...(products.s101 ? [...products.s101.paths] : []),
    ...products.datasets.flatMap((set) => [...set.paths])
  ];
  const missing = listed.filter(([, file]) => !fs.existsSync(file)).map(([file]) => file);
  if (missing.length > 0) {
    const shown = missing.slice(0, MISSING_SHOWN).join(', ');
    const more =
      missing.length > MISSING_SHOWN ? ` and ${String(missing.length - MISSING_SHOWN)} more` : '';
    throw new S100ImportError(
      `The CATALOG.XML of "${name}" lists files the archive does not hold: ${shown}${more}`
    );
  }
}

/**
 * The name a set gets in `targetDir`: its own, unless a chart id elsewhere
 * in the library has it or something there that is no exchange set does,
 * then the first free `<name>-2`, `<name>-3`, … An exchange set of the same
 * name there is replaced, as an uploaded chart file replaces its namesake.
 */
export function setNameIn(targetDir: string, name: string, takenIds: Set<string>): string {
  const taken = new Set([...takenIds].map((id) => id.toLowerCase()));
  const free = (candidate: string): boolean => {
    if (taken.has(candidate.toLowerCase())) {
      return false;
    }
    const existing = path.join(targetDir, candidate);
    return !fs.existsSync(existing) || hasExchangeSetCatalog(existing);
  };
  let candidate = name;
  for (let n = 2; !free(candidate); n++) {
    candidate = `${name}-${String(n)}`;
  }
  return candidate;
}

/**
 * Move an extracted set into `targetDir` as `name`, replacing a set there of
 * that name only once the new one is in place. A failed move leaves the old
 * set as it was.
 */
export async function promoteSet(from: string, targetDir: string, name: string): Promise<void> {
  await fs.promises.mkdir(targetDir, { recursive: true });
  const live = path.join(targetDir, name);
  // A dot folder: the loader skips it while it waits to be removed.
  const backup = path.join(
    targetDir,
    `.${name}.replaced-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`
  );
  const replacing = fs.existsSync(live);
  if (replacing) {
    await fs.promises.rename(live, backup);
  }
  try {
    try {
      await fs.promises.rename(from, live);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') {
        throw err;
      }
      await fs.promises.cp(from, live, { recursive: true });
    }
  } catch (err) {
    await fs.promises.rm(live, { recursive: true, force: true });
    if (replacing) {
      await fs.promises.rename(backup, live);
    }
    throw err;
  }
  if (replacing) {
    await fs.promises.rm(backup, { recursive: true, force: true });
  }
}
