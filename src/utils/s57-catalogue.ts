import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * GDAL's S-57 object class and attribute lists with the Inland ENC classes
 * added (`npm run catalogue:s57`), shipped in the package. Both toolchains
 * point GDAL's `S57_CSV` at a copy of it: without it, inland buoys and
 * beacons land in the skipped `Generic` layer.
 */
export const S57_CATALOGUE_DIR = fileURLToPath(
  new URL('../../assets/s57-catalogue', import.meta.url)
);

export const S57_CATALOGUE_FILES = [
  's57objectclasses.csv',
  's57attributes.csv',
  's57agencies.csv',
  's57expectedinput.csv'
] as const;

/** Where the container toolchain stages the catalogue, inside its output directory. */
export const S57_CATALOGUE_SUBDIR = '.s57-catalogue';

/** Copies the catalogue into `dir`, for a toolchain that cannot read the package. */
export function copyS57Catalogue(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const file of S57_CATALOGUE_FILES) {
    fs.copyFileSync(path.join(S57_CATALOGUE_DIR, file), path.join(dir, file));
  }
}
