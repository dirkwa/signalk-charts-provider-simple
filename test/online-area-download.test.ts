import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AreaDownloadError,
  AreaDownloader,
  MAX_AREA_RESERVE_BYTES,
  MAX_AREA_TILES,
  MAX_COVERAGE_CELLS,
  MIN_AREA_RESERVE_BYTES,
  areaReserveBytes,
  areaTiles,
  countAreaTiles,
  countKeptAreaTiles,
  expectedTileBytes,
  keptCoverage,
  type AreaBbox,
  type AreaDownloadJob
} from '../dist/utils/online-area-download.js';
import { normalizeRing } from '../dist/utils/area-polygon.js';
import {
  OnlineTileProxy,
  OnlineTileStore,
  type OnlineTileSource,
  type TileFetcher
} from '../dist/utils/online-tile-cache.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const SOURCE: OnlineTileSource = { kind: 'xyz', url: 'https://t/{z}/{x}/{y}' };
const FIJI: AreaBbox = [177.2, -18.2, 178.6, -17.2];
const FIJI_WIDE: AreaBbox = [175, -20, -175, -10];

describe('area tiles', () => {
  it('counts exactly the tiles it lists', () => {
    const listed = [...areaTiles(FIJI, 5, 11)];
    assert.strictEqual(listed.length, countAreaTiles(FIJI, 5, 11));
    assert.strictEqual(new Set(listed.map((t) => t.join('/'))).size, listed.length);
  });

  it('lists lower zoom levels first', () => {
    const zooms = [...areaTiles(FIJI, 3, 6)].map(([z]) => z);
    assert.deepStrictEqual(
      zooms,
      [...zooms].sort((a, b) => a - b)
    );
  });

  it('is the whole world at zoom 0', () => {
    assert.deepStrictEqual([...areaTiles([-180, -85, 180, 85], 0, 0)], [[0, 0, 0]]);
  });

  it('splits an area that crosses the antimeridian at 180°', () => {
    const tiles = [...areaTiles([179, -18, -179, -17], 4, 4)];
    assert.deepStrictEqual(
      tiles.map(([, x]) => x),
      [15, 0]
    );
  });

  it('lists each tile once when the two halves of a crossing area meet', () => {
    const bbox: AreaBbox = [179, -18, -179, -17];
    const tiles = [...areaTiles(bbox, 0, 1)];
    assert.strictEqual(new Set(tiles.map((t) => t.join('/'))).size, tiles.length);
    assert.strictEqual(tiles.length, countAreaTiles(bbox, 0, 1));
    assert.strictEqual(tiles.filter(([z]) => z === 0).length, 1);
  });
});

describe('AreaDownloader', () => {
  let dir: string | null = null;
  let store: OnlineTileStore | null = null;

  afterEach(() => {
    store?.close();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function setup(
    fetchTile: TileFetcher,
    freeBytes?: () => number | null,
    sizeBytes?: () => number | null
  ): AreaDownloader {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'area-'));
    store = new OnlineTileStore(dir);
    const disk = freeBytes && { store, freeBytes, sizeBytes };
    return new AreaDownloader(new OnlineTileProxy(store, fetchTile), 2, disk);
  }

  async function finished(downloader: AreaDownloader, id: string): Promise<AreaDownloadJob> {
    for (let i = 0; i < 500; i++) {
      const job = downloader.get(id);
      if (job && job.status !== 'running') {
        return job;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('download did not finish');
  }

  const request = { chartId: 'depths', catalogId: 'depths', source: SOURCE, bbox: FIJI };

  it('fetches every tile once and skips the ones already kept', async () => {
    const fetched: string[] = [];
    const downloader = setup((url) => {
      fetched.push(url);
      return Promise.resolve({ data: PNG });
    });
    const first = await finished(
      downloader,
      downloader.start({ ...request, minzoom: 6, maxzoom: 9 }).id
    );
    assert.strictEqual(first.status, 'completed');
    assert.strictEqual(first.done, first.total);
    assert.strictEqual(first.fetched, first.total);
    assert.strictEqual(fetched.length, first.total);
    assert.strictEqual(store?.stats('depths').tiles, first.total);

    const again = await finished(
      downloader,
      downloader.start({ ...request, minzoom: 6, maxzoom: 9 }).id
    );
    assert.strictEqual(again.fetched, 0);
    assert.strictEqual(fetched.length, first.total);
  });

  it('gives up when the provider stops answering', async () => {
    const downloader = setup(() => Promise.resolve(null));
    const job = await finished(
      downloader,
      downloader.start({ ...request, minzoom: 8, maxzoom: 12 }).id
    );
    assert.strictEqual(job.status, 'failed');
    assert.match(job.error ?? '', /stopped answering/);
    assert.ok(job.done < job.total);
  });

  it('fetches only the tiles a drawn area touches, and needs no space for those kept', async () => {
    const asked: string[] = [];
    let free: number | null = null;
    const downloader = setup(
      (url) => {
        asked.push(url);
        return Promise.resolve({ data: PNG });
      },
      () => free
    );
    const polygon = normalizeRing([
      [0, 0],
      [20, 0],
      [0, 20]
    ]);
    const request = {
      chartId: 'chart',
      catalogId: 'chart',
      source: SOURCE,
      bbox: [0, 0, 20, 20] as AreaBbox,
      polygon,
      minzoom: 6,
      maxzoom: 6
    };
    const job = downloader.start(request);
    assert.deepStrictEqual(job.polygon, polygon);
    await finished(downloader, job.id);
    const touched = [...areaTiles(polygon, 6, 6)].map((t) => `https://t/${t.join('/')}`);
    assert.deepStrictEqual(asked.sort(), touched.sort());
    assert.ok(touched.length < countAreaTiles(request.bbox, 6, 6));

    free = MAX_AREA_RESERVE_BYTES;
    assert.strictEqual(downloader.start(request).total, touched.length);
    assert.throws(
      () => downloader.start({ ...request, chartId: 'other', polygon: undefined }),
      (err: unknown) => err instanceof AreaDownloadError && err.status === 507
    );
  });

  it('refuses a huge drawn area without counting all of it', () => {
    const downloader = setup(() => Promise.resolve({ data: PNG }));
    const started = performance.now();
    assert.throws(
      () =>
        downloader.start({
          chartId: 'chart',
          catalogId: 'chart',
          source: SOURCE,
          bbox: [-170, -80, 170, 80],
          polygon: normalizeRing([
            [-170, -80],
            [170, -80],
            [0, 80]
          ]),
          minzoom: 20,
          maxzoom: 24
        }),
      /too many tiles/
    );
    assert.ok(performance.now() - started < 1000);
  });

  it('counts tiles the provider has none of as done, not failed', async () => {
    const downloader = setup(() => Promise.resolve('absent'));
    const job = await finished(
      downloader,
      downloader.start({ ...request, minzoom: 8, maxzoom: 12 }).id
    );
    assert.strictEqual(job.status, 'completed');
    assert.strictEqual(job.failed, 0);
    assert.strictEqual(job.done, job.total);
  });

  it('reports a failure only once every tile in flight has ended', async () => {
    // One worker fails fast while the other is still waiting on a slow answer.
    let slow: ((answer: { data: Uint8Array } | null) => void) | null = null;
    let calls = 0;
    const downloader = setup(() => {
      calls++;
      if (calls === 1) {
        return new Promise((resolve) => {
          slow = resolve;
        });
      }
      return Promise.resolve(null);
    });
    const { id } = downloader.start({ ...request, minzoom: 8, maxzoom: 12 });
    for (let i = 0; i < 200 && calls < 26; i++) {
      await new Promise((r) => setTimeout(r, 1));
    }
    assert.strictEqual(downloader.get(id)?.status, 'running');
    (slow as ((answer: { data: Uint8Array } | null) => void) | null)?.({ data: PNG });
    const job = await finished(downloader, id);
    assert.strictEqual(job.status, 'failed');
  });

  it('stops when cancelled', async () => {
    const downloader = setup(
      () => new Promise((resolve) => setTimeout(() => resolve({ data: PNG }), 5))
    );
    const { id } = downloader.start({ ...request, minzoom: 8, maxzoom: 12 });
    assert.ok(downloader.cancel(id));
    const job = await finished(downloader, id);
    assert.strictEqual(job.status, 'cancelled');
    assert.ok(job.done < job.total);
  });

  it("stops a chart's downloads and waits until their last tile is written", async () => {
    let inFlight = 0;
    let written = 0;
    const downloader = setup(async () => {
      inFlight++;
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      written++;
      return { data: PNG };
    });
    const { id } = downloader.start({ ...request, minzoom: 8, maxzoom: 12 });
    await new Promise((r) => setTimeout(r, 12));
    await downloader.stop('depths');
    assert.strictEqual(inFlight, 0);
    assert.strictEqual(downloader.get(id)?.status, 'cancelled');
    const after = written;
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(written, after);
  });

  it('refuses areas too large, inverted zoom ranges and a second download of one chart', () => {
    const downloader = setup(() => new Promise(() => {}));
    assert.throws(
      () => downloader.start({ ...request, bbox: [-180, -85, 180, 85], minzoom: 0, maxzoom: 10 }),
      (err: unknown) => err instanceof AreaDownloadError && /tiles/.test(err.message)
    );
    assert.ok(countAreaTiles([-180, -85, 180, 85], 0, 10) > MAX_AREA_TILES);
    assert.throws(
      () => downloader.start({ ...request, minzoom: 9, maxzoom: 8 }),
      AreaDownloadError
    );
    downloader.start({ ...request, minzoom: 6, maxzoom: 6 });
    assert.throws(
      () => downloader.start({ ...request, minzoom: 6, maxzoom: 6 }),
      /already downloading/
    );
    downloader.cancelAll();
  });

  it("holds to the provider's pace, one request at a time", async () => {
    let inFlight = 0;
    let most = 0;
    const downloader = setup(async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await Promise.resolve();
      inFlight--;
      return { data: PNG };
    });
    const started = Date.now();
    const { id } = downloader.start({
      ...request,
      minzoom: 6,
      maxzoom: 8,
      limits: { requestsPerSecond: 100 }
    });
    const job = await finished(downloader, id);
    assert.strictEqual(job.status, 'completed');
    assert.strictEqual(most, 1);
    // Timers may fire a little early, so allow some slack per request.
    assert.ok(
      Date.now() - started >= (job.fetched - 1) * 5,
      `took ${String(Date.now() - started)} ms`
    );

    // Tiles already kept cost the provider nothing and need no wait.
    const againStarted = Date.now();
    const again = await finished(
      downloader,
      downloader.start({ ...request, minzoom: 6, maxzoom: 8, limits: { requestsPerSecond: 1 } }).id
    );
    assert.strictEqual(again.fetched, 0);
    assert.ok(Date.now() - againStarted < 1000);
  });

  it('paces a provider once, however many charts use it, and stops mid-pause', async () => {
    const downloader = setup(() => Promise.resolve({ data: PNG }));
    const limits = { requestsPerSecond: 0.2 };
    const { id } = downloader.start({ ...request, minzoom: 6, maxzoom: 8, limits });
    assert.throws(
      () => downloader.start({ ...request, chartId: 'depths-2', minzoom: 6, maxzoom: 8, limits }),
      /already downloading/
    );
    // Let the first request go out, so the worker is in its five-second pause.
    await new Promise((r) => setTimeout(r, 50));
    const stopping = Date.now();
    await downloader.stop('depths');
    assert.ok(Date.now() - stopping < 1000, `took ${String(Date.now() - stopping)} ms`);
    assert.strictEqual(downloader.get(id)?.status, 'cancelled');
  });

  it("refuses an area larger than the provider's limit", () => {
    const downloader = setup(() => new Promise(() => {}));
    const total = countAreaTiles(FIJI, 6, 9);
    assert.throws(
      () =>
        downloader.start({ ...request, minzoom: 6, maxzoom: 9, limits: { maxTiles: total - 1 } }),
      (err: unknown) =>
        err instanceof AreaDownloadError && err.message.includes(`at most ${String(total - 1)}`)
    );
    downloader.start({ ...request, minzoom: 6, maxzoom: 9, limits: { maxTiles: total } });
    downloader.cancelAll();
  });

  const outOfSpace = (err: unknown) => err instanceof AreaDownloadError && err.status === 507;

  it('refuses an area that would eat into the space left for the server', () => {
    const needed = countAreaTiles(FIJI, 6, 9) * expectedTileBytes({ tiles: 0, bytes: 0 });
    let free = MAX_AREA_RESERVE_BYTES + needed - 1;
    const downloader = setup(
      () => new Promise(() => {}),
      () => free
    );
    assert.throws(() => downloader.start({ ...request, minzoom: 6, maxzoom: 9 }), outOfSpace);
    assert.deepStrictEqual(downloader.list(), []);
    free++;
    downloader.start({ ...request, minzoom: 6, maxzoom: 9 });
    downloader.cancelAll();
  });

  it('checks the space against a new file when the kept one is damaged', () => {
    const downloader = setup(
      () => new Promise(() => {}),
      () => Number.MAX_SAFE_INTEGER
    );
    const file = path.join(dir ?? '', 'depths.mbtiles');
    fs.writeFileSync(file, 'not a database');
    const job = downloader.start({ ...request, minzoom: 6, maxzoom: 9 });
    assert.strictEqual(job.status, 'running');
    assert.strictEqual(fs.readFileSync(`${file}.damaged`, 'utf8'), 'not a database');
    downloader.cancelAll();
  });

  it('leaves a share of the disk free, within bounds', () => {
    const GB = 1024 ** 3;
    assert.strictEqual(areaReserveBytes(null), MAX_AREA_RESERVE_BYTES);
    assert.strictEqual(areaReserveBytes(2 * GB), MIN_AREA_RESERVE_BYTES);
    assert.strictEqual(areaReserveBytes(16 * GB), 0.05 * 16 * GB);
    assert.strictEqual(areaReserveBytes(256 * GB), MAX_AREA_RESERVE_BYTES);
  });

  it('takes a small area on a nearly full small disk', () => {
    const disk = 16 * 1024 ** 3;
    const needed = countAreaTiles(FIJI, 6, 9) * expectedTileBytes({ tiles: 0, bytes: 0 });
    let free = areaReserveBytes(disk) + needed - 1;
    const downloader = setup(
      () => new Promise(() => {}),
      () => free,
      () => disk
    );
    assert.ok(free < MAX_AREA_RESERVE_BYTES);
    assert.throws(() => downloader.start({ ...request, minzoom: 6, maxzoom: 9 }), outOfSpace);
    free++;
    downloader.start({ ...request, minzoom: 6, maxzoom: 9 });
    downloader.cancelAll();
  });

  it('refuses nothing when the free space cannot be told', () => {
    const downloader = setup(
      () => new Promise(() => {}),
      () => null
    );
    downloader.start({ ...request, minzoom: 6, maxzoom: 9 });
    downloader.cancelAll();
  });

  it('needs no space for tiles kept already, also across the antimeridian', async () => {
    let free = Number.MAX_SAFE_INTEGER;
    const downloader = setup(
      () => Promise.resolve({ data: PNG }),
      () => free
    );
    const area = { ...request, bbox: [178, -18, -178, -16] as AreaBbox, minzoom: 6 };
    await finished(downloader, downloader.start({ ...area, maxzoom: 9 }).id);
    free = 0;
    const again = await finished(downloader, downloader.start({ ...area, maxzoom: 9 }).id);
    assert.strictEqual(again.status, 'completed');
    assert.throws(() => downloader.start({ ...area, maxzoom: 10 }), outOfSpace);
  });

  it('stops a running download once the disk runs low, and keeps its tiles', async () => {
    let free = Number.MAX_SAFE_INTEGER;
    const downloader = setup(
      () => {
        free = MAX_AREA_RESERVE_BYTES - 1;
        return Promise.resolve({ data: PNG });
      },
      () => free
    );
    const job = await finished(
      downloader,
      downloader.start({ ...request, minzoom: 8, maxzoom: 12 }).id
    );
    assert.strictEqual(job.status, 'failed');
    assert.match(job.error ?? '', /free on the server's disk/);
    assert.ok(job.fetched >= 200 && job.fetched < job.total);
    assert.strictEqual(store?.stats('depths').tiles, job.fetched);
  });

  it("judges a tile's size by the chart's own once enough are kept", () => {
    assert.strictEqual(expectedTileBytes({ tiles: 100, bytes: 1_000_000 }), 10_000);
    assert.strictEqual(
      expectedTileBytes({ tiles: 2, bytes: 2 }),
      expectedTileBytes({ tiles: 0, bytes: 0 })
    );
  });

  it('counts levels a service does not offer as done, not failed', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'area-'));
    store = new OnlineTileStore(dir);
    const downloader = new AreaDownloader(
      new OnlineTileProxy(store, () => Promise.resolve({ data: PNG })),
      2
    );
    const { id } = downloader.start({
      ...request,
      source: { kind: 'xyz', url: 'https://t/{z-2}/{y}/{x}' },
      minzoom: 0,
      maxzoom: 3
    });
    const job = await finished(downloader, id);
    assert.strictEqual(job.status, 'completed');
    assert.strictEqual(job.failed, 0);
    assert.strictEqual(job.fetched, countAreaTiles(FIJI, 2, 3));
  });
});

describe('OnlineTileStore.clear', () => {
  it('drops every kept tile of a chart', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clear-'));
    const store = new OnlineTileStore(dir);
    store.put('depths', 1, 0, 0, PNG, 1);
    assert.strictEqual(store.stats('depths').tiles, 1);
    store.clear('depths');
    assert.deepStrictEqual(store.stats('depths'), { tiles: 0, bytes: 0 });
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('countKeptAreaTiles', () => {
  it('counts the kept tiles a drawn area touches, and none beside or between its arms', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kept-'));
    const store = new OnlineTileStore(dir);
    // A "C" across the antimeridian: most of its columns have two runs of rows.
    const ring = normalizeRing([
      [170, 20],
      [190, 20],
      [190, 12],
      [176, 12],
      [176, -2],
      [190, -2],
      [190, -10],
      [170, -10]
    ]);
    const around: AreaBbox = [160, -20, -160, 30];
    const touched = new Set([...areaTiles(ring, 5, 7)].map((t) => t.join('/')));
    let expected = 0;
    let beside = 0;
    for (const [z, x, y] of areaTiles(around, 5, 7)) {
      // Gaps, so a run of rows is not kept whole.
      if ((x + 2 * y) % 5 === 0) {
        continue;
      }
      store.put('depths', z, x, y, PNG, 1);
      if (touched.has([z, x, y].join('/'))) {
        expected++;
      } else {
        beside++;
      }
    }
    assert.ok(expected > 0 && beside > 0);
    assert.strictEqual(countKeptAreaTiles(store, 'depths', ring, 5, 7), expected);
    assert.strictEqual(countKeptAreaTiles(store, 'depths', around, 5, 7), expected + beside);
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('keptCoverage', () => {
  let dir: string;
  let store: OnlineTileStore;

  afterEach(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function openStore(): void {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-'));
    store = new OnlineTileStore(dir);
  }

  it('lists the kept tiles of a zoom level one by one, downloaded apart from browsed', () => {
    openStore();
    store.put('depths', 8, 10, 20, PNG, 1, true);
    store.put('depths', 8, 11, 20, PNG, 1);
    store.put('depths', 7, 5, 10, PNG, 1, true);
    const bbox: AreaBbox = [-180, 60, -160, 85];
    const coverage = keptCoverage(store, 'depths', bbox, 8);
    assert.strictEqual(coverage.cellZoom, 8);
    const byTile = new Map(
      coverage.cells.map(([x, y, p, b]) => [`${String(x)}/${String(y)}`, [p, b]])
    );
    assert.deepStrictEqual(byTile.get('10/20'), [1, 0]);
    assert.deepStrictEqual(byTile.get('11/20'), [0, 1]);
    assert.strictEqual(coverage.cells.length, 2);
  });

  it('counts a large view in coarser cells', () => {
    openStore();
    store.put('depths', 12, 2048, 2040, PNG, 1, true);
    store.put('depths', 12, 2049, 2041, PNG, 1, true);
    store.put('depths', 12, 2050, 2040, PNG, 1);
    const coverage = keptCoverage(store, 'depths', [-60, -60, 60, 60], 12);
    assert.ok(coverage.cellZoom < 12);
    const pinned = coverage.cells.reduce((sum, c) => sum + c[2], 0);
    const browsed = coverage.cells.reduce((sum, c) => sum + c[3], 0);
    assert.deepStrictEqual([pinned, browsed], [2, 1]);
    assert.ok(coverage.cells.length <= MAX_COVERAGE_CELLS);
  });

  it('finds kept tiles on both sides of the antimeridian', () => {
    openStore();
    const z = 6;
    store.put('depths', z, 63, 35, PNG, 1, true);
    store.put('depths', z, 0, 35, PNG, 1, true);
    store.put('depths', z, 30, 35, PNG, 1, true);
    const coverage = keptCoverage(store, 'depths', FIJI_WIDE, z);
    const columns = coverage.cells.map(([x]) => x).sort((a, b) => a - b);
    assert.deepStrictEqual(columns, [0, 63]);
  });

  it('answers with no cells for a chart with nothing kept', () => {
    openStore();
    assert.deepStrictEqual(keptCoverage(store, 'nothing', FIJI, 5).cells, []);
  });
});
