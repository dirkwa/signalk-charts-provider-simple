import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  areaTiles,
  MAX_AREA_RESERVE_BYTES,
  MIN_AREA_RESERVE_BYTES,
  type AreaBbox
} from '../dist/utils/online-area-download.js';
import {
  AreaExporter,
  AreaExportError,
  exportMetadata,
  type AreaExportJob,
  type AreaExportRequest
} from '../dist/utils/online-area-export.js';
import { OnlineTileStore } from '../dist/utils/online-tile-cache.js';
import { open } from '../dist/utils/mbtiles-reader.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const KIEL: AreaBbox = [10, 54.2, 10.6, 54.6];

/** The tile [x, y] of a zoom level that holds a position. */
function tileAt(z: number, lon: number, lat: number): [number, number] {
  for (const [, x, y] of areaTiles([lon, lat, lon, lat], z, z)) {
    return [x, y];
  }
  throw new Error('no tile');
}

const request: AreaExportRequest = {
  catalogId: 'depths',
  name: 'Ocean Depths',
  description: 'Depth shading.',
  terms: {
    attribution: 'Test Office',
    license: 'CC BY 4.0',
    licenseUrl: 'https://example.com/license'
  },
  bbox: KIEL,
  minzoom: 4,
  maxzoom: 9
};

describe('AreaExporter', () => {
  let dir = '';
  let store: OnlineTileStore;
  let exporter: AreaExporter;
  let free: number | null = null;
  let size: number | null = null;

  function setup(): void {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-'));
    store = new OnlineTileStore(path.join(dir, 'cache'));
    exporter = new AreaExporter(
      store,
      path.join(dir, 'exports'),
      () => free,
      () => size
    );
    free = null;
    size = null;
  }

  function keep(z: number, lon: number, lat: number, data = PNG): void {
    store.put('depths', z, ...tileAt(z, lon, lat), data, 1000);
  }

  async function finished(job: AreaExportJob): Promise<AreaExportJob> {
    const deadline = Date.now() + 10_000;
    while (exporter.get(job.id)?.status === 'building' && Date.now() < deadline) {
      await sleep(10);
    }
    const done = exporter.get(job.id);
    assert.ok(done && done.status !== 'building');
    return done;
  }

  function rows(file: string, sql: string): Record<string, unknown>[] {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db
        .prepare(sql)
        .all()
        .map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  }

  afterEach(async () => {
    await exporter.stop();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('copies the kept tiles of the area and zoom range, and nothing else', async () => {
    setup();
    keep(3, 10.3, 54.4); // below the range
    keep(8, 10.3, 54.4);
    keep(9, 10.3, 54.4);
    keep(9, 30, 54.4); // outside the area
    keep(10, 10.3, 54.4); // above the range
    const job = await finished(exporter.start(request));
    assert.strictEqual(job.status, 'ready');
    assert.strictEqual(job.tiles, 2);
    assert.strictEqual(job.fileName, 'depths-z4-9.mbtiles');
    const file = exporter.file(job.id);
    assert.ok(file);
    assert.deepStrictEqual(
      rows(file, 'SELECT zoom_level AS z, tile_column AS x, tile_row AS y FROM tiles ORDER BY z'),
      [8, 9].map((z) => {
        const [x, y] = tileAt(z, 10.3, 54.4);
        return { z, x, y: 2 ** z - 1 - y };
      })
    );
  });

  it('writes a chart this plugin reads, naming its source, license and limits', async () => {
    setup();
    keep(8, 10.3, 54.4);
    keep(9, 10.1, 54.4, JPEG);
    keep(9, 10.59, 54.4, JPEG);
    const job = await finished(exporter.start(request));
    const file = exporter.file(job.id);
    assert.ok(file);
    const metadata = Object.fromEntries(
      rows(file, 'SELECT name, value FROM metadata').map((r) => [r.name, r.value])
    ) as Record<string, string>;
    assert.strictEqual(metadata.name, 'Ocean Depths');
    assert.strictEqual(metadata.attribution, 'Test Office. Not for navigation.');
    assert.match(metadata.description, /^Depth shading\. .*CC BY 4\.0\. Not for navigation\.$/);
    assert.strictEqual(metadata.license, 'CC BY 4.0, https://example.com/license');
    assert.strictEqual(metadata.format, 'jpg');
    assert.deepStrictEqual([metadata.minzoom, metadata.maxzoom], ['8', '9']);
    const reader = await open(file);
    try {
      assert.deepStrictEqual(reader.getInfo().bounds, KIEL);
      const tile = reader.getTile(9, ...tileAt(9, 10.1, 54.4));
      assert.deepStrictEqual([...(tile?.data ?? [])], [...JPEG]);
    } finally {
      reader.close();
    }
  });

  it('exports both sides of the antimeridian', async () => {
    setup();
    keep(9, 179.5, -17);
    keep(9, -179.5, -17);
    keep(9, 0, -17);
    const job = await finished(exporter.start({ ...request, bbox: [179, -18, -179, -16] }));
    assert.strictEqual(job.tiles, 2);
    const file = exporter.file(job.id);
    assert.ok(file);
    assert.deepStrictEqual(rows(file, "SELECT value FROM metadata WHERE name = 'bounds'"), [
      { value: '-180.000000,-18.000000,180.000000,-16.000000' }
    ]);
  });

  it('keeps the bounds in order for an area beyond the map edge', () => {
    setup();
    const bounds = (bbox: AreaBbox) =>
      new Map(exportMetadata({ ...request, bbox })).get('bounds')?.split(',').map(Number);
    assert.deepStrictEqual(bounds([10, 86, 11, 87]), [10, 85.0511, 11, 85.0511]);
    assert.deepStrictEqual(bounds([10, -90, 11, 90]), [10, -85.0511, 11, 85.0511]);
  });

  it('refuses an area without kept tiles, and a disk without room', () => {
    setup();
    const status = (expected: number) => (err: unknown) =>
      err instanceof AreaExportError && err.status === expected;
    assert.throws(() => exporter.start(request), status(404));
    keep(9, 10.3, 54.4);
    free = MAX_AREA_RESERVE_BYTES + PNG.length - 1;
    assert.throws(() => exporter.start(request), status(507));
    free++;
    const job = exporter.start(request);
    assert.strictEqual(exporter.file(job.id), null);
    assert.ok(exporter.isBuilding('depths'));
    assert.throws(() => exporter.start(request), status(409));
  });

  it('leaves less free on a small disk', async () => {
    setup();
    keep(9, 10.3, 54.4);
    size = 4 * 1024 ** 3;
    free = MIN_AREA_RESERVE_BYTES + PNG.length - 1;
    assert.throws(() => exporter.start(request), AreaExportError);
    free++;
    assert.strictEqual((await finished(exporter.start(request))).status, 'ready');
  });

  it('says so when the kept tiles are damaged', () => {
    setup();
    fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'cache', 'depths.mbtiles'), 'not a database');
    assert.throws(
      () => exporter.start(request),
      (err: unknown) => err instanceof AreaExportError && /could not be read/.test(err.message)
    );
  });

  it('keeps one file, until it is downloaded or replaced', async () => {
    setup();
    keep(9, 10.3, 54.4);
    const exports = path.join(dir, 'exports');
    const first = await finished(exporter.start(request));
    const second = await finished(exporter.start(request));
    assert.strictEqual(exporter.get(first.id), null);
    assert.deepStrictEqual(fs.readdirSync(exports), [`${second.id}.mbtiles`]);
    exporter.finished(second.id);
    assert.strictEqual(exporter.file(second.id), null);
    assert.deepStrictEqual(fs.readdirSync(exports), []);
  });

  it('keeps the ready file when its replacement has no room, and counts its space', async () => {
    setup();
    keep(9, 10.3, 54.4);
    const first = await finished(exporter.start(request));
    const file = exporter.file(first.id);
    assert.ok(file);
    free = MAX_AREA_RESERVE_BYTES + PNG.length - 1 - fs.statSync(file).size;
    assert.throws(() => exporter.start(request), AreaExportError);
    assert.strictEqual(exporter.file(first.id), file);
    assert.ok(fs.existsSync(file));
    free++;
    const transferEnded = exporter.transferStarted(first.id);
    assert.throws(() => exporter.start(request), AreaExportError);
    transferEnded();
    assert.strictEqual((await finished(exporter.start(request))).status, 'ready');
  });

  it('reports the tiles the file holds, not those counted before', async () => {
    setup();
    keep(9, 10.3, 54.4);
    const measure = store.measure.bind(store);
    store.measure = (...args) => ({ ...measure(...args), tiles: 99, bytes: 99 });
    const started = exporter.start(request);
    assert.strictEqual(started.tiles, 99);
    const job = await finished(started);
    assert.deepStrictEqual([job.tiles, job.bytes], [1, PNG.length]);
  });

  it('clears what an earlier run left, and stops with the chart', async () => {
    setup();
    const exports = path.join(dir, 'exports');
    fs.mkdirSync(exports);
    fs.writeFileSync(path.join(exports, 'old.mbtiles'), 'x');
    exporter = new AreaExporter(
      store,
      exports,
      () => null,
      () => null
    );
    assert.ok(!fs.existsSync(exports));
    keep(9, 10.3, 54.4);
    const job = exporter.start(request);
    await exporter.stop('other');
    assert.ok(exporter.get(job.id));
    await exporter.stop('depths');
    assert.strictEqual(exporter.get(job.id), null);
    assert.deepStrictEqual(fs.readdirSync(exports), []);
  });
});
