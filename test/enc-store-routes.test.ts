/**
 * The shared ENC store as the plugin serves it: the in-process
 * `__signalk_chartsProviderEnc` global, the `/enc-store` routes, and the
 * chart sets it shares at start.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

import type { Plugin } from '@signalk/server-api';
import type { ChartsProviderEncGlobal, ExtendedServerAPI } from '../dist/types.js';
import pluginFactoryDefault from '../dist/index.js';
import { downloadManager } from '../dist/utils/download-manager.js';
import { chartOwner, chartSetOwner, storeCollection } from '../dist/utils/enc-store.js';

const pluginFactory = pluginFactoryDefault as unknown as (app: ExtendedServerAPI) => Plugin;

after(() => {
  downloadManager.removeAllListeners();
});

type PluginRouter = Parameters<NonNullable<Plugin['registerWithRouter']>>[0];
type RouteHandler = (req: unknown, res: unknown) => void | Promise<void>;

function createRouterStub(): { router: PluginRouter; handlers: Map<string, RouteHandler> } {
  const handlers = new Map<string, RouteHandler>();
  const record =
    (method: string) =>
    (routePath: string, handler: RouteHandler): PluginRouter => {
      handlers.set(`${method} ${routePath}`, handler);
      return {} as PluginRouter;
    };
  const router = {
    get: record('get'),
    post: record('post'),
    put: record('put'),
    delete: record('delete')
  } as unknown as PluginRouter;
  return { router, handlers };
}

interface FakeRes {
  statusCode: number;
  body: unknown;
  sent: { file: string; options: Record<string, unknown> } | null;
  done: Promise<void>;
  status(code: number): FakeRes;
  json(payload: unknown): FakeRes;
  sendFile(file: string, options: Record<string, unknown>): void;
}

function makeRes(): FakeRes {
  let finish: () => void = () => {};
  const res: FakeRes = {
    statusCode: 200,
    body: undefined,
    sent: null,
    done: new Promise((resolve) => {
      finish = resolve;
    }),
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      finish();
      return res;
    },
    sendFile(file, options) {
      res.sent = { file, options };
      finish();
    }
  };
  return res;
}

function writeCell(dir: string, name: string): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.000`), `base ${name}`);
  return path.join(dir, `${name}.000`);
}

describe('ENC store routes and global', () => {
  it('shares chart sets at start, serves collections and files, and withdraws on stop', async () => {
    const configPath = fs.mkdtempSync(path.join(os.tmpdir(), 'enc-store-routes-'));
    const dataDir = path.join(configPath, 'plugin-config-data', 'signalk-charts-provider-simple');
    const chartPath = path.join(configPath, 'charts');
    fs.mkdirSync(chartPath, { recursive: true });
    // A chart set kept by an earlier version: its definition and its cached cell.
    fs.mkdirSync(path.join(dataDir, 'custom-catalogs'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'custom-catalogs', 'Gulf.json'),
      JSON.stringify({ name: 'Gulf', status: 'converted', convertedChartPath: 'Gulf.mbtiles' })
    );
    const cellDir = path.join(dataDir, 'chart-set-cache', 'Gulf', 'cells', 'FI5AAAAA');
    writeCell(path.join(cellDir, 'raw'), 'FI5AAAAA');
    fs.writeFileSync(
      path.join(cellDir, 'cell.json'),
      JSON.stringify({ version: 'FI5AAAAA_ED001_UP000', exportRevision: 2, image: 'x', bytes: 1 })
    );

    const app = {
      config: { configPath, ssl: false, version: '2.0.0', getExternalPort: () => 3000 },
      debug: () => {},
      error: () => {},
      setPluginStatus: () => {},
      setPluginError: () => {},
      getDataDirPath: () => dataDir,
      registerResourceProvider: () => {},
      handleMessage: () => {},
      subscriptionmanager: { subscribe: () => {}, unsubscribe: () => {} }
    } as unknown as ExtendedServerAPI;
    // The data dir is the server's to give from start() on.
    let started = false;
    const getDataDirPath = app.getDataDirPath.bind(app);
    app.getDataDirPath = () => {
      assert.ok(started, 'the data dir is asked for before start()');
      return getDataDirPath();
    };
    const plugin = pluginFactory(app);
    started = true;
    const { router, handlers } = createRouterStub();
    plugin.registerWithRouter?.(router);
    // No WFS proxy: stopped, it keeps its store open in the data dir for the next start,
    // and on Windows the folder cannot then be removed.
    plugin.start({ chartPath, wfsProxy: false }, () => {});
    const g = globalThis as unknown as ChartsProviderEncGlobal;

    try {
      const deadline = Date.now() + 5000;
      while (
        (!g.__signalk_chartsProviderEnc ||
          g.__signalk_chartsProviderEnc.collections().length === 0) &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const api = g.__signalk_chartsProviderEnc;
      assert.ok(api, 'the ENC store is published');
      assert.strictEqual(api.apiVersion, 1);
      assert.strictEqual(api.root, path.join(dataDir, 'enc-store'));
      assert.deepStrictEqual(
        api.collections().map((c) => [c.id, c.kind, c.chart, c.cellCount]),
        [['Gulf', 'chart-set', 'Gulf.mbtiles', 1]]
      );
      assert.strictEqual(api.collection('Gulf')?.cells[0]?.version, 'FI5AAAAA_ED001_UP000');

      // A converted chart's cells, as keepCells stores them.
      const base = writeCell(path.join(configPath, 'upload', 'ENC_ROOT'), 'US5MA1AM');
      await storeCollection({
        owner: chartOwner('US5MA1AM.mbtiles'),
        preferredId: 'US5MA1AM.mbtiles',
        name: 'US5MA1AM',
        kind: 'conversion',
        chart: 'US5MA1AM.mbtiles',
        source: 'upload',
        cells: [{ base }],
        mode: 'link'
      });

      const list = makeRes();
      await handlers.get('get /enc-store')?.({}, list);
      const listed = list.body as { keepEncCells: boolean; collections: { id: string }[] };
      assert.strictEqual(listed.keepEncCells, false);
      assert.deepStrictEqual(
        listed.collections.map((c) => c.id),
        ['Gulf', 'US5MA1AM']
      );

      const one = makeRes();
      await handlers.get('get /enc-store/:collection')?.({ params: { collection: 'Gulf' } }, one);
      assert.strictEqual((one.body as { cellCount: number }).cellCount, 1);
      const none = makeRes();
      await handlers.get('get /enc-store/:collection')?.({ params: { collection: 'Nope' } }, none);
      assert.strictEqual(none.statusCode, 404);

      const file = makeRes();
      await handlers.get('get /enc-store/:collection/:cell/:file')?.(
        { params: { collection: 'Gulf', cell: 'FI5AAAAA', file: 'FI5AAAAA.000' } },
        file
      );
      assert.strictEqual(file.sent?.file, path.join(api.root, 'Gulf', 'FI5AAAAA', 'FI5AAAAA.000'));
      // The data dir is normally under ~/.signalk, a dot directory.
      assert.strictEqual(file.sent.options.dotfiles, 'allow');
      const outside = makeRes();
      await handlers.get('get /enc-store/:collection/:cell/:file')?.(
        { params: { collection: 'Gulf', cell: 'FI5AAAAA', file: 'collection.json' } },
        outside
      );
      assert.strictEqual(outside.statusCode, 404);

      // What a reader finds of a collection, and the cells reaching an area.
      assert.ok(api.state && api.cellsIn && api.requestArea, 'the additions are published');
      assert.deepStrictEqual(api.state('Gulf'), { state: 'ready' });
      assert.deepStrictEqual(api.state('Nope'), { state: 'absent' });
      const stateRes = makeRes();
      await handlers.get('get /enc-store/:collection/state')?.(
        { params: { collection: 'US5MA1AM' } },
        stateRes
      );
      assert.deepStrictEqual(stateRes.body, { state: 'ready' });
      // Without the ENC index no extent is known, so every cell reaches every area.
      assert.deepStrictEqual(
        api.cellsIn([20, 59, 21, 60]).map((c) => [c.cell, c.collection, c.version]),
        [
          ['FI5AAAAA', 'Gulf', 'FI5AAAAA_ED001_UP000'],
          ['US5MA1AM', 'US5MA1AM', undefined]
        ]
      );
      // A box the store cannot answer whole is refused, not answered in part.
      for (const bad of [
        [NaN, 59, NaN, 60],
        [190, 59, 200, 60],
        [20, 61, 21, 60]
      ] as const) {
        assert.throws(() => api.cellsIn?.(bad), TypeError);
      }
      const area = makeRes();
      await handlers.get('get /enc-area')?.({ query: { bbox: '20,59,21,60' } }, area);
      assert.strictEqual((area.body as { cells: unknown[] }).cells.length, 2);
      const badArea = makeRes();
      await handlers.get('get /enc-area')?.({ query: { bbox: '20,61,21,60' } }, badArea);
      assert.strictEqual(badArea.statusCode, 400);
      const emptyPart = makeRes();
      await handlers.get('get /enc-area')?.({ query: { bbox: '20,,21,60' } }, emptyPart);
      assert.strictEqual(emptyPart.statusCode, 400);
      // Area downloads are off unless the user turns them on.
      assert.strictEqual(api.requestArea([20, 59, 21, 60], 'test').accepted, false);
      const ask = makeRes();
      await handlers.get('post /enc-area')?.(
        { body: { bbox: [20, 59, 21, 60], requester: 'test' } },
        ask
      );
      assert.strictEqual(ask.statusCode, 400);
      assert.match((ask.body as { reason: string }).reason, /turn on/);

      // A chart set's cells go with the set; a converted chart's on request.
      const setDelete = makeRes();
      await handlers.get('delete /enc-store/:collection')?.(
        { params: { collection: 'Gulf' } },
        setDelete
      );
      assert.strictEqual(setDelete.statusCode, 409);
      const chartDelete = makeRes();
      await handlers.get('delete /enc-store/:collection')?.(
        { params: { collection: 'US5MA1AM' } },
        chartDelete
      );
      await chartDelete.done;
      assert.deepStrictEqual(chartDelete.body, { success: true });
      assert.deepStrictEqual(
        api.collections().map((c) => c.id),
        ['Gulf']
      );

      // Deleting the set removes its shared cells.
      const setRemoved = makeRes();
      await handlers.get('delete /custom-catalogs/:id')?.({ params: { id: 'Gulf' } }, setRemoved);
      const removedBy = Date.now() + 5000;
      while (api.collections().length > 0 && Date.now() < removedBy) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepStrictEqual(api.collections(), []);

      // A chart set with no cells shared yet is pending.
      const created = makeRes();
      await handlers.get('post /custom-catalogs')?.({ body: { name: 'Archipelago' } }, created);
      const setId = (created.body as { id: string }).id;
      assert.deepStrictEqual(api.state(setId), { state: 'pending', detail: 'not downloaded yet' });

      // A chart set whose id no collection id holds whole: state names the collection to read.
      const longId = `${'L'.repeat(76)}-set`;
      const stored = await storeCollection({
        owner: chartSetOwner(longId),
        preferredId: longId,
        name: 'Long',
        kind: 'chart-set',
        source: 'chart-set',
        cells: [{ base: writeCell(path.join(configPath, 'long', 'ENC_ROOT'), 'FI5LLLLL') }],
        mode: 'link'
      });
      assert.notStrictEqual(stored.id, longId);
      assert.deepStrictEqual(api.state(longId), { state: 'ready', collection: stored.id });
      assert.deepStrictEqual(api.state(stored.id), { state: 'ready' });
      assert.strictEqual(api.collection(stored.id)?.cells.length, 1);
    } finally {
      plugin.stop?.();
      assert.strictEqual(g.__signalk_chartsProviderEnc, undefined, 'withdrawn on stop');
      fs.rmSync(configPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('starts no area download once the plugin is stopped', async () => {
    const configPath = fs.mkdtempSync(path.join(os.tmpdir(), 'enc-store-stopped-'));
    const dataDir = path.join(configPath, 'plugin-config-data', 'signalk-charts-provider-simple');
    const chartPath = path.join(configPath, 'charts');
    fs.mkdirSync(chartPath, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true }); // the server makes it in getDataDirPath()
    const app = {
      config: { configPath, ssl: false, version: '2.0.0', getExternalPort: () => 3000 },
      debug: () => {},
      error: () => {},
      setPluginStatus: () => {},
      setPluginError: () => {},
      getDataDirPath: () => dataDir,
      registerResourceProvider: () => {},
      handleMessage: () => {},
      subscriptionmanager: { subscribe: () => {}, unsubscribe: () => {} }
    } as unknown as ExtendedServerAPI;
    const plugin = pluginFactory(app);
    const { router, handlers } = createRouterStub();
    plugin.registerWithRouter?.(router);
    plugin.start({ chartPath, wfsProxy: false, encAreaDownloads: true }, () => {});
    const g = globalThis as unknown as ChartsProviderEncGlobal;
    try {
      const deadline = Date.now() + 5000;
      while (!g.__signalk_chartsProviderEnc && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // A peer that kept the API, and a client of the routes, which stay mounted.
      const api = g.__signalk_chartsProviderEnc;
      assert.ok(api?.requestArea, 'the API is published');
      plugin.stop?.();
      assert.deepStrictEqual(api.requestArea([20, 59, 21, 60], 'test'), {
        accepted: false,
        started: false,
        reason: 'Charts Provider is stopped'
      });
      const ask = makeRes();
      await handlers.get('post /enc-area')?.(
        { body: { bbox: [20, 59, 21, 60], requester: 'test' } },
        ask
      );
      assert.strictEqual(ask.statusCode, 400);
      assert.match((ask.body as { reason: string }).reason, /stopped/);
      assert.ok(!fs.existsSync(path.join(dataDir, 'enc-area.json')), 'no area set is made');
    } finally {
      plugin.stop?.();
      fs.rmSync(configPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
