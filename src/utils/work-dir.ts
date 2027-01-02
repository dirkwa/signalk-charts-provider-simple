/** The work folder: see AGENTS.md, *Work folder*. */

import fs from 'fs';
import path from 'path';

import type { ConversionBackend } from './conversion-backend.js';

export const WORK_DIR_NAME = '.charts-provider-cache';

// statfs(2)'s type of a tmpfs, such as /run, under which a GX mounts its SD card.
const TMPFS_MAGIC = 0x01021994;

/**
 * Both folders must exist. What writes to the work folder creates it. A chart
 * folder in memory is one whose disk is not mounted.
 */
export function pickWorkDir(
  dataDir: string,
  chartPath: string,
  engine: ConversionBackend,
  deviceOf: (dir: string) => number = (dir) => fs.statSync(dir).dev,
  inMemory: (dir: string) => boolean = (dir) => fs.statfsSync(dir).type === TMPFS_MAGIC
): string {
  if (engine === 'container' || deviceOf(chartPath) === deviceOf(dataDir) || inMemory(chartPath)) {
    return dataDir;
  }
  return path.resolve(chartPath, WORK_DIR_NAME);
}

/**
 * The folder that holds the cache `name`: the data dir when only that has
 * files of it, else the work folder.
 */
export function cacheHome(name: string, dataDir: string, workDir: string): string {
  return !hasFiles(path.join(workDir, name)) && hasFiles(path.join(dataDir, name))
    ? dataDir
    : workDir;
}

function hasFiles(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}
