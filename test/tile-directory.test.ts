/**
 * Tile folders are sent with `res.sendFile`. Express 5's `send` refuses a path
 * with a dot segment anywhere in it unless told otherwise, and Signal K's own
 * data lives under `~/.signalk`.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import type { Plugin, PluginRouter } from '@signalk/server-api';
import type { ExtendedServerAPI } from '../dist/types.js';
import pluginFactoryDefault from '../dist/index.js';
import { downloadManager } from '../dist/utils/download-manager.js';

const pluginFactory = pluginFactoryDefault as unknown as (app: ExtendedServerAPI) => Plugin;
const TILE_ROUTE = '/resources/charts/:identifier/:z([0-9]+)/:x([0-9]+)/:y([0-9]+)';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function get(url: string): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
        });
      })
      .on('error', reject);
  });
}

describe('tile folders under a dot folder', () => {
  let tempDir: string;
  let plugin: Plugin;
  let server: http.Server;
  let base: string;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tile-dir-'));
    const configPath = path.join(tempDir, '.signalk');
    const chartPath = path.join(configPath, 'charts');
    const chart = path.join(chartPath, 'harbour');
    // TMS rows: tile 2/0/1 is stored as row 2^2 - 1 - 1 = 2.
    fs.mkdirSync(path.join(chart, '2', '0'), { recursive: true });
    fs.writeFileSync(
      path.join(chart, 'tilemapresource.xml'),
      '<TileMap><Title>Harbour</Title><TileFormat extension="png"/></TileMap>'
    );
    fs.writeFileSync(path.join(chart, '2', '0', '2.png'), PNG);
    const dataDir = path.join(configPath, 'plugin-config-data', 'signalk-charts-provider-simple');
    fs.mkdirSync(dataDir, { recursive: true });

    let registered = false;
    const app = {
      config: { configPath, ssl: false, version: '2.0.0', getExternalPort: () => 3000 },
      debug: () => {},
      error: () => {},
      setPluginStatus: () => {},
      setPluginError: () => {},
      getDataDirPath: () => dataDir,
      registerResourceProvider: () => {
        registered = true;
      },
      handleMessage: () => {},
      emitPropertyValue: () => {},
      subscriptionmanager: { subscribe: () => {}, unsubscribe: () => {} }
    } as unknown as ExtendedServerAPI;
    plugin = pluginFactory(app);

    const routes = new Map<string, express.RequestHandler>();
    const register = (routePath: string, handler: express.RequestHandler) => {
      routes.set(routePath, handler);
      return {} as PluginRouter;
    };
    (plugin as unknown as { signalKApiRoutes: (r: PluginRouter) => void }).signalKApiRoutes({
      get: register,
      post: register,
      put: register,
      delete: register
    } as unknown as PluginRouter);
    const tileRoute = routes.get(TILE_ROUTE);
    assert.ok(tileRoute, 'tile route registered');

    plugin.start({ chartPath, wfsProxy: false }, () => {});
    const deadline = Date.now() + 5000;
    while (!registered) {
      assert.ok(Date.now() < deadline, 'charts loaded');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    // Express 5 cannot read the route's Express 4 parameter patterns, so it is mounted plainly.
    server = express().get('/tiles/:identifier/:z/:x/:y', tileRoute).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/tiles/harbour`;
  });

  after(async () => {
    server.close();
    await plugin.stop?.();
    downloadManager.removeAllListeners();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('serves a tile of a folder under ~/.signalk', async () => {
    const res = await get(`${base}/2/0/1`);
    assert.strictEqual(res.status, 200);
    assert.ok(res.body.equals(PNG));
  });

  it('answers 404 for a tile the folder does not have', async () => {
    assert.strictEqual((await get(`${base}/2/1/1`)).status, 404);
  });
});
