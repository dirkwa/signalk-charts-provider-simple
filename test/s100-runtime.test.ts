import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';

import {
  findS100Runtime,
  runtimeFor,
  s100RuntimeHandler,
  S100_RUNTIME_PATH,
  type InstalledRuntime
} from '../dist/utils/s100-runtime.js';

describe('S-100 runtime', () => {
  let parent: string;
  let dir: string;
  let installed: InstalledRuntime;
  let server: Server;
  let base: string;
  let serving = true;

  before(async () => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 's100-runtime-'));
    dir = path.join(parent, 'runtime');
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, 'runtime.json'),
      JSON.stringify({ api: 1, version: '1.6.0', modules: ['render'], luaWasm: 'glue.wasm' })
    );
    fs.writeFileSync(path.join(dir, 'render.js'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(dir, 'glue.wasm'), new Uint8Array([0, 97, 115, 109]));
    fs.writeFileSync(path.join(parent, 'outside.js'), 'secret');
    const found = findS100Runtime(() => path.join(dir, 'runtime.json'));
    assert.ok(found);
    installed = found;

    const app = express();
    app.use(
      S100_RUNTIME_PATH,
      s100RuntimeHandler(installed, () => serving)
    );
    app.use((_req, res) => res.status(404).send('fell through'));
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.close();
    fs.rmSync(parent, { recursive: true, force: true });
  });

  it('names the runtime by the library version, under a path of its own', () => {
    assert.deepStrictEqual(installed.runtime, {
      api: 1,
      version: '1.6.0',
      url: '/signalk-charts-provider-simple/s100-runtime/1.6.0/'
    });
    assert.strictEqual(installed.dir, dir);
  });

  it("names the runtime relative to a list's folder, so it reaches it through a proxy", () => {
    const listDir = '/signalk/v1/api/resources/charts/noumea/';
    const named = runtimeFor(installed.runtime, listDir);
    assert.strictEqual(
      named.url,
      '../../../../../../signalk-charts-provider-simple/s100-runtime/1.6.0/'
    );
    assert.strictEqual(
      new URL(named.url, `http://boat.local${listDir}cells`).pathname,
      installed.runtime.url
    );
    const proxied = `/plugins/signalk-multihelm/master${listDir}cells`;
    assert.strictEqual(
      new URL(named.url, `http://boat.local${proxied}`).pathname,
      `/plugins/signalk-multihelm/master${installed.runtime.url}`
    );
  });

  it('finds none where the manifest cannot be read', () => {
    const broken = path.join(parent, 'broken.json');
    fs.writeFileSync(broken, '{ not json');
    assert.strictEqual(
      findS100Runtime(() => broken),
      null
    );
  });

  it('finds none in a library release without one', () => {
    assert.strictEqual(
      findS100Runtime(() => {
        throw new Error('not exported');
      }),
      null
    );
  });

  it('serves its modules and WebAssembly to keep for good', async () => {
    const js = await fetch(`${base}${installed.runtime.url}render.js`);
    assert.strictEqual(js.status, 200);
    assert.match(js.headers.get('content-type') ?? '', /javascript/);
    assert.match(js.headers.get('cache-control') ?? '', /immutable/);
    assert.strictEqual(await js.text(), 'export const x = 1;\n');
    const wasm = await fetch(`${base}${installed.runtime.url}glue.wasm`);
    assert.strictEqual(wasm.headers.get('content-type'), 'application/wasm');
  });

  it('leaves other versions, missing files and paths out of the folder to the next handler', async () => {
    for (const p of [
      '1.5.0/render.js',
      '1.6.0/',
      '1.6.0/missing.js',
      '1.6.0/..%2Foutside.js',
      '1.6.0/..%2F..%2Foutside.js'
    ]) {
      const res = await fetch(`${base}${S100_RUNTIME_PATH}/${p}`);
      assert.strictEqual(res.status, 404, p);
      assert.strictEqual(await res.text(), 'fell through', p);
    }
  });

  it('serves nothing while the plugin is stopped', async () => {
    serving = false;
    try {
      const res = await fetch(`${base}${installed.runtime.url}render.js`);
      assert.strictEqual(res.status, 404);
    } finally {
      serving = true;
    }
  });
});
