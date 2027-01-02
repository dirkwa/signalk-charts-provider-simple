/**
 * The tile route under Express 5, which the server is moving to: it must register at all
 * (Express 5 refuses regex params such as `:z([0-9]+)`), and a tile folder under a dot
 * folder such as ~/.signalk must still be served (send 1.x refuses dot segments by default).
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';

import type { Plugin, PluginRouter } from '@signalk/server-api';
import type { ExtendedServerAPI } from '../dist/types.js';
import pluginFactoryDefault from '../dist/index.js';
import { downloadManager } from '../dist/utils/download-manager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginFactory = pluginFactoryDefault as unknown as (app: ExtendedServerAPI) => Plugin;
const VECTOR_MBTILES = path.join(__dirname, '..', 'test', 'fixtures', 'test-vector-chart.mbtiles');
const TILE = Buffer.from([0x1a, 0x02, 0x08, 0x01]);

describe('tile route under Express 5', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'express5-tiles-'));
  // Like ~/.signalk: the chart folder sits under a dot folder.
  const chartPath = path.join(tempDir, '.signalk', 'charts');
  let plugin: Plugin | undefined;
  let server: Server | undefined;
  let base = '';

  before(async () => {
    const folder = path.join(chartPath, 'folder');
    fs.mkdirSync(path.join(folder, '2', '0'), { recursive: true });
    fs.writeFileSync(
      path.join(folder, 'metadata.json'),
      JSON.stringify({ name: 'Folder', format: 'pbf', bounds: '0,0,1,1', minzoom: 0, maxzoom: 5 })
    );
    fs.writeFileSync(path.join(folder, '2', '0', '1.pbf'), TILE);
    // A format that would lead out of its folder, to a file beside the charts.
    const escape = path.join(chartPath, 'escape');
    fs.mkdirSync(escape);
    fs.writeFileSync(
      path.join(escape, 'metadata.json'),
      JSON.stringify({ name: 'Escape', format: 'pbf/../../../../secret', bounds: '0,0,1,1' })
    );
    // Where `escape/2/0/1.pbf/../../../../secret` would land.
    fs.writeFileSync(path.join(chartPath, 'secret'), 'not a tile');
    fs.copyFileSync(VECTOR_MBTILES, path.join(chartPath, 'enc.mbtiles'));
    const dataDir = path.join(tempDir, 'plugin-config-data', 'signalk-charts-provider-simple');
    fs.mkdirSync(dataDir, { recursive: true });

    let resources:
      { methods: { listResources: (q: object) => Promise<Record<string, object>> } } | undefined;
    const app = {
      config: { configPath: tempDir, ssl: false, version: '2.0.0', getExternalPort: () => 3000 },
      debug: () => {},
      error: () => {},
      setPluginStatus: () => {},
      setPluginError: () => {},
      getDataDirPath: () => dataDir,
      registerResourceProvider: (p: typeof resources) => {
        resources = p;
      },
      handleMessage: () => {},
      emitPropertyValue: () => {},
      subscriptionmanager: { subscribe: () => {}, unsubscribe: () => {} }
    } as unknown as ExtendedServerAPI;

    plugin = pluginFactory(app);
    // No WFS proxy: stopped, it keeps its store open in the data dir for the next start.
    plugin.start({ chartPath, wfsProxy: false }, () => {});
    const deadline = Date.now() + 5000;
    for (;;) {
      const listed = await resources?.methods.listResources({});
      if (listed?.folder && listed.enc) {
        break;
      }
      assert.ok(Date.now() < deadline, 'both charts are loaded');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const router = express.Router();
    (plugin as unknown as { signalKApiRoutes: (r: PluginRouter) => void }).signalKApiRoutes(
      router as unknown as PluginRouter
    );
    const web = express();
    web.use(router);
    // What no route of the plugin answered.
    web.use((_req, res) => {
      res.sendStatus(418);
    });
    server = await new Promise<Server>((resolve) => {
      const started = web.listen(0, '127.0.0.1', () => {
        resolve(started);
      });
    });
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/resources/charts`;
  });

  // Registering the routes is what fails on Express 5 if a route string is wrong, so the
  // cleanup must not depend on the server having started.
  after(async () => {
    try {
      const started = server;
      if (started) {
        await new Promise((resolve) => started.close(resolve));
      }
    } finally {
      try {
        await plugin?.stop?.();
      } finally {
        downloadManager.removeAllListeners();
        fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  });

  it('serves a tile folder under a dot folder', async () => {
    const res = await fetch(`${base}/folder/2/0/1`);
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(Buffer.from(await res.arrayBuffer()), TILE);
    assert.strictEqual(res.headers.get('cache-control'), 'no-cache');
  });

  it('answers a missing tile of the folder 404', async () => {
    assert.strictEqual((await fetch(`${base}/folder/2/0/2`)).status, 404);
  });

  it('serves an MBTiles chart through the same route', async () => {
    const res = await fetch(`${base}/enc/2/0/1`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('content-type'), 'application/x-protobuf');
  });

  it('leaves an address that is not a tile to the other routes', async () => {
    for (const tile of ['folder/a/0/1', 'folder/2/0/1.png', 'enc/2/0/-1']) {
      assert.strictEqual((await fetch(`${base}/${tile}`)).status, 418, tile);
    }
  });

  it('serves no tile folder whose format leads out of it', async () => {
    const listed = await fetch(`${base}/escape`);
    assert.strictEqual(listed.status, 404);
    const tile = await fetch(`${base}/escape/2/0/1`);
    assert.strictEqual(tile.status, 404);
    assert.notStrictEqual(await tile.text(), 'not a tile');
  });
});
