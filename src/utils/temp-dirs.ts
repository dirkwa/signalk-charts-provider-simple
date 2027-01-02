/**
 * The startup sweep of the temporary folders downloads and conversions make
 * in the work folder (utils/work-dir.ts), for the ones a crash or server
 * restart left behind.
 *
 * `start()` runs again on every config save while downloads and conversions
 * the previous start began keep running in their folders. Nothing runs in a
 * folder before the process's first start with it, so only then can every
 * matching folder be a leftover: the sweep runs once per work folder per
 * process. A folder whose own cleanup failed during a run is removed at the
 * next server start.
 */

import fs from 'fs';
import path from 'path';

const TEMP_DIR_PATTERN =
  /^((s57-download-|rnc-download-|pilot-download-|shp-download-|gshhg-|convert-upload-|custom-catalog-)\d+|convert-local-\w+)$/;

const sweptWorkDirs = new Set<string>();

/**
 * Remove the temporary folders in `workDir` on the first call for it in this
 * process; later calls remove nothing. Returns the names removed. A folder
 * that cannot be removed is left for the next server start.
 */
export function sweepLeftoverTempDirs(workDir: string): string[] {
  const key = path.resolve(workDir);
  if (sweptWorkDirs.has(key)) {
    return [];
  }
  sweptWorkDirs.add(key);
  const removed: string[] = [];
  for (const entry of fs.readdirSync(workDir, { withFileTypes: true })) {
    if (entry.isDirectory() && TEMP_DIR_PATTERN.test(entry.name)) {
      try {
        fs.rmSync(path.join(workDir, entry.name), { recursive: true, force: true });
        removed.push(entry.name);
      } catch {
        // Locked or vanished: the next server start tries again.
      }
    }
  }
  return removed;
}
