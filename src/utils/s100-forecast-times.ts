import fs from 'node:fs/promises';
import path from 'node:path';

import type { DatasetExchangeSet } from './s100-exchange-set.js';

/**
 * The instants of a set's forecasts (S-104, S-111), read from the dataset
 * files themselves: the exchange catalogue gives only each dataset's first
 * and last instant, not its time step. Kept per file by size and modification
 * time, so a set rewritten every hour reads only its new files.
 */
const known = new Map<string, { product: string; stamp: string; times: string[] }>();

/** HDF5 files start with it (S-100 HDF5 datasets carry no user block). */
const HDF5_SIGNATURE = [0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a];

type Opener = (bytes: Uint8Array) => Promise<{ series: { times: string[] }[]; close: () => void }>;

async function opener(product: string): Promise<Opener | null> {
  switch (product) {
    case 'S-104':
      return (await import('@dirkwa/s-100/s104')).openS104;
    case 'S-111':
      return (await import('@dirkwa/s-100/s111')).openS111;
    default:
      return null;
  }
}

async function fileTimes(file: string, product: string, open: Opener): Promise<string[]> {
  const stat = await fs.stat(file);
  const stamp = `${String(stat.size)}:${String(stat.mtimeMs)}`;
  const hit = known.get(file);
  if (hit?.stamp === stamp) {
    return hit.times;
  }
  const bytes = new Uint8Array(await fs.readFile(file));
  if (!HDF5_SIGNATURE.every((b, i) => bytes[i] === b)) {
    throw new Error(`${file} is not an HDF5 file`);
  }
  const dataset = await open(bytes);
  try {
    const times = [...new Set(dataset.series.flatMap((s) => s.times))];
    known.set(file, { product, stamp, times });
    return times;
  } finally {
    dataset.close();
  }
}

/**
 * Every instant the set's datasets hold, oldest first, as ISO 8601; empty
 * for a product without times or when any of its files cannot be read, since
 * the instants of the others would give a shorter timeline than the set's.
 */
export async function forecastInstants(set: DatasetExchangeSet): Promise<string[]> {
  const open = await opener(set.product);
  if (!open) {
    return [];
  }
  const listed = new Set(set.paths.values());
  const inRoot = set.root.endsWith(path.sep) ? set.root : set.root + path.sep;
  for (const [file, entry] of known) {
    if (entry.product === set.product && file.startsWith(inRoot) && !listed.has(file)) {
      known.delete(file);
    }
  }
  const instants = new Set<number>();
  for (const dataset of set.datasets) {
    const file = set.paths.get(dataset.file);
    if (!file) {
      return [];
    }
    try {
      for (const t of await fileTimes(file, set.product, open)) {
        instants.add(Date.parse(t));
      }
    } catch {
      known.delete(file);
      return [];
    }
  }
  return [...instants]
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b)
    .map((t) => new Date(t).toISOString());
}
