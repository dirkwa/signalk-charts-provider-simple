// A ZIP uploaded in My Charts holding S-57 or BSB charts rather than
// MBTiles is converted, into the folder it was uploaded to.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

import type { Plugin } from '@signalk/server-api';
import type { ExtendedServerAPI } from '../dist/types.js';
import pluginFactoryDefault from '../dist/index.js';
import { downloadManager } from '../dist/utils/download-manager.js';
import { getConvertingCount } from '../dist/utils/catalog-manager.js';
import { getConversionProgress } from '../dist/utils/rnc-converter.js';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';

const pluginFactory = pluginFactoryDefault as unknown as (app: ExtendedServerAPI) => Plugin;

type PluginRouter = Parameters<NonNullable<Plugin['registerWithRouter']>>[0];
type RouteHandler = (req: unknown, res: unknown) => void | Promise<void>;

interface FakeRes {
  statusCode: number;
  body: unknown;
  done: boolean;
  headersSent: boolean;
  status(code: number): FakeRes;
  json(payload: unknown): FakeRes;
}

function makeRes(): FakeRes {
  return {
    statusCode: 200,
    body: undefined,
    done: false,
    headersSent: false,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      this.done = true;
      this.headersSent = true;
      return this;
    }
  };
}

async function waitFor(check: () => boolean, what: string, ms = 10000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(check(), what);
}

// A minimal STORED ZIP, as in zip-extract.test.ts.
function storedZip(entries: { name: string; data: Buffer }[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cd, eocd]);
}

describe('PUT /upload-zip-chunk with charts to convert', () => {
  let tempDir: string;
  let chartPath: string;
  let dataDir: string;
  let plugin: Plugin;
  const handlers = new Map<string, RouteHandler>();

  const upload = async (name: string, entries: string[], folder = '/'): Promise<FakeRes> => {
    const handler = handlers.get('put /upload-zip-chunk');
    assert.ok(handler, 'route should be registered');
    const zip = storedZip(
      entries.map((entry) => ({ name: entry, data: Buffer.from('not a chart') }))
    );
    const req = Object.assign(Readable.from([zip]), {
      headers: {
        'x-upload-id': `u${String(Date.now())}`,
        'x-upload-filename': encodeURIComponent(name),
        'x-chunk-index': '0',
        'x-total-chunks': '1',
        'x-target-folder': encodeURIComponent(folder)
      }
    });
    const res = makeRes();
    await handler(req, res);
    await waitFor(() => res.done, 'route should answer');
    return res;
  };

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-zip-convert-'));
    chartPath = path.join(tempDir, 'charts');
    fs.mkdirSync(path.join(chartPath, 'Harbours'), { recursive: true });
    dataDir = path.join(tempDir, 'plugin-config-data', 'signalk-charts-provider-simple');
    fs.mkdirSync(dataDir, { recursive: true });

    let started = false;
    const app = {
      config: { configPath: tempDir, ssl: false, version: '2.0.0', getExternalPort: () => 3000 },
      debug: () => {},
      error: () => {},
      setPluginStatus: () => {},
      setPluginError: () => {},
      getDataDirPath: () => dataDir,
      registerResourceProvider: () => {
        started = true;
      },
      handleMessage: () => {},
      getPluginsList: () => Promise.resolve([]),
      getSelfPath: () => undefined,
      subscriptionmanager: { subscribe: () => {}, unsubscribe: () => {} }
    } as unknown as ExtendedServerAPI;

    plugin = pluginFactory(app);
    const router = {
      get: () => router,
      post: () => router,
      delete: () => router,
      put: (routePath: string, handler: RouteHandler) => {
        handlers.set(`put ${routePath}`, handler);
        return router;
      }
    } as unknown as PluginRouter;
    plugin.registerWithRouter?.(router);
    plugin.start({ chartPath, wfsProxy: false }, () => {});
    await waitFor(() => started, 'resource provider should register');
  });

  after(() => {
    plugin.stop?.();
    downloadManager.removeAllListeners();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('converts BSB charts, cleaning up after a failed conversion', async () => {
    const res = await upload('Harbour Plans.zip', ['BSB_ROOT/harbour_1.KAP'], '/Harbours');
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body, {
      success: true,
      chartNumber: 'Harbour_Plans',
      message: 'Conversion started'
    });

    await waitFor(() => getConvertingCount() === 0, 'conversion should end', 30000);
    assert.strictEqual(getConversionProgress('Harbour_Plans')?.status, 'failed');
    assert.deepStrictEqual(fs.readdirSync(path.join(chartPath, 'Harbours')), []);
    assert.ok(!fs.readdirSync(dataDir).some((f) => f.startsWith('convert-upload-')));
  });

  it('names the chart the same whatever the case of the .zip suffix', async () => {
    const res = await upload('Bay.ZIP', ['BSB_ROOT/bay_1.KAP']);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual((res.body as { chartNumber: string }).chartNumber, 'Bay');
    await waitFor(() => getConvertingCount() === 0, 'conversion should end', 30000);
    assert.strictEqual(getConversionProgress('Bay')?.status, 'failed');
  });

  it('refuses an archive with no charts at all', async () => {
    const res = await upload('notes.zip', ['readme.txt']);
    assert.strictEqual(res.statusCode, 400);
    assert.match((res.body as { error: string }).error, /No charts found/);
    assert.strictEqual(getConvertingCount(), 0);
  });
});
