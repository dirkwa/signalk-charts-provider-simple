/**
 * Worker thread: writes one exported area. It imports nothing of the plugin,
 * whose modules keep timers that would keep the thread from ending.
 */

import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import type { TileBlock } from './online-tile-cache.js';

/** "MPBX", which marks an SQLite file as MBTiles. */
const MBTILES_APPLICATION_ID = 0x4d504258;

/** What the worker needs to write one file. */
export interface AreaExportInput {
  source: string;
  target: string;
  blocks: TileBlock[];
  metadata: [string, string][];
}

/** What the worker answers: the kept tiles can have changed since they were counted. */
export interface AreaExportResult {
  tiles: number;
  bytes: number;
}

/** Providers mix PNG and JPEG in one layer; MBTiles names one format, so the more common one. */
function commonFormat(db: DatabaseSync): string {
  const row = db
    .prepare(
      `SELECT CASE
                WHEN substr(tile_data, 1, 4) = x'89504e47' THEN 'png'
                WHEN substr(tile_data, 1, 3) = x'ffd8ff' THEN 'jpg'
                WHEN substr(tile_data, 1, 4) = x'52494646' THEN 'webp'
                ELSE 'png'
              END AS format
       FROM tiles GROUP BY format ORDER BY COUNT(*) DESC LIMIT 1`
    )
    .get() as { format: string } | undefined;
  return row?.format ?? 'png';
}

function writeAreaExport({ source, target, blocks, metadata }: AreaExportInput): AreaExportResult {
  const db = new DatabaseSync(target);
  try {
    // A file that is not finished is thrown away, so nothing guards its writes.
    db.exec(`
      PRAGMA journal_mode = OFF;
      PRAGMA synchronous = OFF;
      PRAGMA application_id = ${String(MBTILES_APPLICATION_ID)};
      CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE tiles (
        zoom_level INTEGER NOT NULL,
        tile_column INTEGER NOT NULL,
        tile_row INTEGER NOT NULL,
        tile_data BLOB NOT NULL,
        PRIMARY KEY (zoom_level, tile_column, tile_row)
      );
    `);
    db.prepare('ATTACH DATABASE ? AS src').run(source);
    const copy = db.prepare(
      `INSERT INTO main.tiles (zoom_level, tile_column, tile_row, tile_data)
       SELECT zoom_level, tile_column, tile_row, tile_data FROM src.tiles
       WHERE zoom_level = ? AND tile_column BETWEEN ? AND ? AND tile_row BETWEEN ? AND ?`
    );
    for (const { zoom, columns, rows } of blocks) {
      copy.run(zoom, ...columns, ...rows);
    }
    db.exec('DETACH DATABASE src');
    const { lo, hi, ...written } = db
      .prepare(
        `SELECT MIN(zoom_level) AS lo, MAX(zoom_level) AS hi,
                COUNT(*) AS tiles, COALESCE(SUM(LENGTH(tile_data)), 0) AS bytes FROM tiles`
      )
      .get() as unknown as AreaExportResult & { lo: number | null; hi: number | null };
    if (lo === null || hi === null) {
      throw new Error('The tiles of this area are no longer kept');
    }
    const insert = db.prepare('INSERT INTO metadata (name, value) VALUES (?, ?)');
    for (const [name, value] of [
      ...metadata,
      ['format', commonFormat(db)],
      ['minzoom', String(lo)],
      ['maxzoom', String(hi)]
    ]) {
      insert.run(name, value);
    }
    return written;
  } finally {
    db.close();
  }
}

parentPort?.postMessage(writeAreaExport(workerData as AreaExportInput));
