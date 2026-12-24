/**
 * Route-level tests for S-101 and HDF5 (S-102) charts: an exchange set in the chart
 * folder is served on the v2 provider (not on v1, nor to peer plugins as
 * tiles), each chart's URL lists its files, and only the files its catalog
 * names are served.
 */

import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

import type { Plugin } from '@signalk/server-api';
import type { ChartsProviderS100Api, ExtendedServerAPI } from '../dist/types.js';
import pluginFactoryDefault from '../dist/index.js';
import { downloadManager } from '../dist/utils/download-manager.js';
import { findS100Runtime } from '../dist/utils/s100-runtime.js';

const pluginFactory = pluginFactoryDefault as unknown as (app: ExtendedServerAPI) => Plugin;

type ResourceProvider = Parameters<ExtendedServerAPI['registerResourceProvider']>[0];
type PluginRouter = Parameters<NonNullable<Plugin['registerWithRouter']>>[0];
type RouteHandler = (req: unknown, res: unknown) => void;
type Path = { path: string; value: unknown };

interface Answer {
  status: number;
  body?: unknown;
  file?: string;
  fileOptions?: unknown;
  type?: string;
  headers?: Record<string, string>;
}

/** Call a route and wait for its answer: a status, JSON, or a file sent. */
async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for background work');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function call(
  handler: RouteHandler | undefined,
  params: Record<string, string>,
  body?: unknown
) {
  assert.ok(handler, 'route should be registered');
  const out: Answer = { status: 200 };
  await new Promise<void>((resolve) => {
    const res = {
      headersSent: false,
      status(code: number) {
        out.status = code;
        return res;
      },
      type(t: string) {
        out.type = t;
        return res;
      },
      set(name: string, value: string) {
        out.headers = { ...out.headers, [name]: value };
        return res;
      },
      json(body: unknown) {
        out.body = body;
        resolve();
      },
      send(body?: unknown) {
        out.body = body;
        resolve();
      },
      sendFile(file: string, options: unknown) {
        out.file = file;
        out.fileOptions = options;
        resolve();
      }
    };
    handler({ params, body }, res);
  });
  return out;
}

const CELL = '101AA00AAAAAAAAA';

/** A cell file that is a symbolic link to a file outside the set. */
const LINKED = '101AA00BBBBBBBBB';

const dataset = (cell: string): string => `
    <S100XC:S100_DatasetDiscoveryMetadata>
      <S100XC:fileName>file:/S-101/DATASET_FILES/${cell}.000</S100XC:fileName>
      <S100XC:notForNavigation>false</S100XC:notForNavigation>
      <S100XC:editionNumber>1</S100XC:editionNumber>
      <S100XC:updateNumber>0</S100XC:updateNumber>
      <S100XC:boundingBox>
        <gex:westBoundLongitude><gco:Decimal>-72</gco:Decimal></gex:westBoundLongitude>
        <gex:eastBoundLongitude><gco:Decimal>-71</gco:Decimal></gex:eastBoundLongitude>
        <gex:southBoundLatitude><gco:Decimal>46</gco:Decimal></gex:southBoundLatitude>
        <gex:northBoundLatitude><gco:Decimal>47</gco:Decimal></gex:northBoundLatitude>
      </S100XC:boundingBox>
      <S100XC:productSpecification><S100XC:productIdentifier>S-101</S100XC:productIdentifier></S100XC:productSpecification>
    </S100XC:S100_DatasetDiscoveryMetadata>`;

const SURFACE = '102AA0012345N01234W';

const surface = `
    <S100XC:S100_DatasetDiscoveryMetadata>
      <S100XC:fileName>file:/S-102/DATASET_FILES/${SURFACE}/16/${SURFACE}.h5</S100XC:fileName>
      <S100XC:notForNavigation>false</S100XC:notForNavigation>
      <S100XC:editionNumber>16</S100XC:editionNumber>
      <S100XC:issueDate>2025-10-22</S100XC:issueDate>
      <S100XC:boundingBox>
        <gex:westBoundLongitude><gco:Decimal>-71.16</gco:Decimal></gex:westBoundLongitude>
        <gex:eastBoundLongitude><gco:Decimal>-71.14</gco:Decimal></gex:eastBoundLongitude>
        <gex:southBoundLatitude><gco:Decimal>46.83</gco:Decimal></gex:southBoundLatitude>
        <gex:northBoundLatitude><gco:Decimal>46.84</gco:Decimal></gex:northBoundLatitude>
      </S100XC:boundingBox>
      <S100XC:productSpecification><S100XC:productIdentifier>S-102</S100XC:productIdentifier></S100XC:productSpecification>
    </S100XC:S100_DatasetDiscoveryMetadata>`;

const CATALOG = `<?xml version="1.0" encoding="UTF-8"?>
<S100XC:S100_ExchangeCatalogue xmlns:S100XC="http://www.iho.int/s100/xc/5.2" xmlns:gco="http://standards.iso.org/iso/19115/-3/gco/1.0" xmlns:gex="http://standards.iso.org/iso/19115/-3/gex/1.0">
  <S100XC:datasetDiscoveryMetadata>${dataset(CELL)}${dataset(LINKED)}${surface}
  </S100XC:datasetDiscoveryMetadata>
</S100XC:S100_ExchangeCatalogue>`;

/** A list's runtime leads from the list's URL to the installed runtime. */
const assertRuntimeFrom = (runtime: unknown, identifier: string, list: string) => {
  const installed = findS100Runtime()?.runtime;
  assert.ok(installed, 'the installed library has a runtime');
  const named = runtime as { api: number; version: string; url: string };
  assert.strictEqual(named.api, installed.api);
  assert.strictEqual(named.version, installed.version);
  assert.ok(!named.url.startsWith('/'), 'relative to the list');
  assert.strictEqual(
    new URL(named.url, `http://boat/signalk/v1/api/resources/charts/${identifier}/${list}`)
      .pathname,
    installed.url
  );
};

describe('S-101 chart routes', () => {
  let tempDir: string;
  let setRoot: string;
  let pluginDataDir: string;
  let symlinked = false;
  let plugin: Plugin;
  let provider: ResourceProvider | undefined;
  const v1Handlers = new Map<string, RouteHandler>();
  const pluginHandlers = new Map<string, RouteHandler>();
  /** The charts announced in deltas, in order: their id and whether they were withdrawn. */
  const announced: [string, boolean][] = [];
  let fetches: {
    callCount: () => number;
    mockImplementation: (fn: (input: Parameters<typeof fetch>[0]) => Promise<Response>) => void;
  };
  let publishInternetState: (state: string) => void = () => {};
  const offered = new Map<string, unknown>();

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 's101-routes-'));
    const chartPath = path.join(tempDir, 'charts');
    setRoot = path.join(chartPath, 'quebec', 'S100_ROOT');
    fs.mkdirSync(path.join(setRoot, 'S-101', 'DATASET_FILES'), { recursive: true });
    fs.writeFileSync(path.join(setRoot, 'CATALOG.XML'), CATALOG);
    fs.writeFileSync(path.join(setRoot, 'S-101', 'DATASET_FILES', `${CELL}.000`), 'cell');
    fs.mkdirSync(path.join(setRoot, 'S-102', 'DATASET_FILES', SURFACE, '16'), { recursive: true });
    fs.writeFileSync(
      path.join(setRoot, 'S-102', 'DATASET_FILES', SURFACE, '16', `${SURFACE}.h5`),
      'surface'
    );
    fs.writeFileSync(path.join(setRoot, 'secret.txt'), 'not a cell');
    // A set named like an Object property: its charts are `constructor` and `constructor-s102`.
    fs.cpSync(path.join(chartPath, 'quebec'), path.join(chartPath, 'sets', 'constructor'), {
      recursive: true
    });
    fs.writeFileSync(path.join(tempDir, 'outside.txt'), 'outside the set');
    try {
      fs.symlinkSync(
        path.join(tempDir, 'outside.txt'),
        path.join(setRoot, 'S-101', 'DATASET_FILES', `${LINKED}.000`)
      );
      symlinked = true;
    } catch {
      // Windows without the symlink privilege: that case is not tested there.
    }

    pluginDataDir = path.join(tempDir, 'plugin-config-data', 'signalk-charts-provider-simple');
    fs.mkdirSync(pluginDataDir, { recursive: true });
    fetches = mock.method(globalThis, 'fetch', () => Promise.reject(new TypeError('offline'))).mock;
    const app = {
      config: { configPath: tempDir, ssl: false, version: '2.0.0', getExternalPort: () => 3000 },
      debug: () => {},
      error: () => {},
      setPluginStatus: () => {},
      setPluginError: () => {},
      getDataDirPath: () => pluginDataDir,
      registerResourceProvider: (p: ResourceProvider) => {
        provider = p;
      },
      handleMessage: (_id: string, delta: { updates?: { values?: Path[] }[] }) => {
        for (const v of delta.updates?.flatMap((u) => u.values ?? []) ?? []) {
          if (v.path.startsWith('resources.charts.')) {
            announced.push([v.path.slice('resources.charts.'.length), v.value === null]);
          }
        }
      },
      subscriptionmanager: {
        subscribe: (
          _subscription: unknown,
          _unsubscribes: unknown,
          _onError: unknown,
          onDelta: (delta: unknown) => void
        ) => {
          publishInternetState = (state) => {
            onDelta({ updates: [{ values: [{ path: 'network.internet.state', value: state }] }] });
          };
        },
        unsubscribe: () => {}
      },
      getSelfPath: () => undefined,
      emitPropertyValue: (name: string, value: unknown) => {
        offered.set(name, value);
      }
    } as unknown as ExtendedServerAPI;
    plugin = pluginFactory(app);
    const handlers = new Map<string, RouteHandler>();
    const router = {
      get: (routePath: string, handler: RouteHandler) => handlers.set(`get ${routePath}`, handler),
      post: () => router,
      put: () => router,
      delete: () => router
    } as unknown as PluginRouter;
    (plugin as unknown as { signalKApiRoutes: (r: PluginRouter) => void }).signalKApiRoutes(router);
    for (const [k, v] of handlers) {
      v1Handlers.set(k, v);
    }
    plugin.registerWithRouter?.({
      get: () => undefined,
      post: (routePath: string, handler: RouteHandler) =>
        pluginHandlers.set(`post ${routePath}`, handler),
      put: () => undefined,
      delete: (routePath: string, handler: RouteHandler) =>
        pluginHandlers.set(`delete ${routePath}`, handler),
      use: () => undefined
    } as unknown as PluginRouter);
    plugin.start({ chartPath, wfsProxy: false }, () => {});
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const charts = provider
        ? ((await provider.methods.listResources({})) as Record<string, unknown>)
        : {};
      if ('quebec' in charts && 'quebec-s102' in charts) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  after(() => {
    plugin.stop?.();
    mock.restoreAll();
    downloadManager.removeAllListeners();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('serves the set on v2 with its cell list as URL, not on v1', async () => {
    assert.ok(provider);
    const v2 = (await provider.methods.listResources({})) as Record<
      string,
      { type: string; format: string; url: string; bounds: number[] }
    >;
    assert.deepStrictEqual(
      {
        type: v2.quebec.type,
        format: v2.quebec.format,
        url: v2.quebec.url,
        bounds: v2.quebec.bounds
      },
      {
        type: 'S-101',
        format: 'iso8211',
        url: '/signalk/v1/api/resources/charts/quebec/cells',
        bounds: [-72, 46, -71, 47]
      }
    );
    const v1 = await call(v1Handlers.get('get /resources/charts'), {});
    assert.ok(!('quebec' in (v1.body as Record<string, unknown>)));
    const one = await call(v1Handlers.get('get /resources/charts/:identifier'), {
      identifier: 'quebec'
    });
    assert.strictEqual(one.status, 404);
  });

  it('offers the S-100 charts with their files to peer plugins', () => {
    const offer = offered.get('chartsProviderS100') as ChartsProviderS100Api | undefined;
    assert.strictEqual(offer?.apiVersion, 1);
    const charts = offer.charts().filter((c) => c.id.startsWith('quebec'));
    const s101 = charts.find((c) => c.id === 'quebec');
    assert.strictEqual(s101?.product, 'S-101');
    assert.strictEqual(fs.realpathSync(s101.root), fs.realpathSync(path.dirname(setRoot)));
    const cell = s101.cells?.find((c) => c.name === CELL);
    assert.deepStrictEqual(cell?.files, [`${CELL}.000`]);
    assert.deepStrictEqual(
      cell.paths.map((p) => fs.realpathSync(p)),
      [fs.realpathSync(path.join(setRoot, 'S-101', 'DATASET_FILES', `${CELL}.000`))]
    );
    const s102 = charts.find((c) => c.id === 'quebec-s102');
    assert.strictEqual(s102?.product, 'S-102');
    assert.deepStrictEqual(
      s102.datasets?.map((d) => [d.name, fs.realpathSync(d.path)]),
      [
        [
          SURFACE,
          fs.realpathSync(
            path.join(setRoot, 'S-102', 'DATASET_FILES', SURFACE, '16', `${SURFACE}.h5`)
          )
        ]
      ]
    );
  });

  it('lists the cells with the URLs of their files', async () => {
    const list = await call(v1Handlers.get('get /resources/charts/:identifier/cells'), {
      identifier: 'quebec'
    });
    const body = list.body as {
      product: string;
      catalogue: string;
      runtime: unknown;
      cells: { name: string; files: string[] }[];
    };
    assert.strictEqual(body.product, 'S-101');
    assert.strictEqual(body.catalogue, 'catalogue');
    assertRuntimeFrom(body.runtime, 'quebec', 'cells');
    assert.deepStrictEqual(body.cells[0].files, [`cells/${CELL}.000`]);
    assert.strictEqual(
      new URL(body.cells[0].files[0], 'http://boat/signalk/v1/api/resources/charts/quebec/cells')
        .pathname,
      `/signalk/v1/api/resources/charts/quebec/cells/${CELL}.000`
    );
  });

  it('serves only the files the catalog lists', async () => {
    const route = v1Handlers.get('get /resources/charts/:identifier/cells/:file');
    const cell = await call(route, { identifier: 'quebec', file: `${CELL}.000` });
    assert.strictEqual(
      cell.file,
      fs.realpathSync(path.join(setRoot, 'S-101', 'DATASET_FILES', `${CELL}.000`))
    );
    assert.strictEqual(cell.type, 'application/octet-stream');
    // The chart folder is often under ~/.signalk.
    assert.deepStrictEqual(cell.fileOptions, { dotfiles: 'allow' });
    if (symlinked) {
      const linked = await call(route, { identifier: 'quebec', file: `${LINKED}.000` });
      assert.strictEqual(linked.status, 404, 'a link leading out of the set');
      assert.strictEqual(linked.file, undefined);
    }
    for (const file of ['secret.txt', 'CATALOG.XML', `../S100_ROOT/CATALOG.XML`]) {
      const other = await call(route, { identifier: 'quebec', file });
      assert.strictEqual(other.status, 404, file);
      assert.strictEqual(other.file, undefined);
    }
    const unknown = await call(v1Handlers.get('get /resources/charts/:identifier/cells'), {
      identifier: 'nope'
    });
    assert.strictEqual(unknown.status, 404);
  });

  it("serves the set's S-102 surfaces as a chart of their own, on v2 only", async () => {
    assert.ok(provider);
    const v2 = (await provider.methods.listResources({})) as Record<
      string,
      { type: string; format: string; url: string; bounds: number[] }
    >;
    const chart = v2['quebec-s102'];
    assert.deepStrictEqual(
      { type: chart.type, format: chart.format, url: chart.url, bounds: chart.bounds },
      {
        type: 'S-102',
        format: 'hdf5',
        url: '/signalk/v1/api/resources/charts/quebec-s102/datasets',
        bounds: [-71.16, 46.83, -71.14, 46.84]
      }
    );
    const v1 = await call(v1Handlers.get('get /resources/charts'), {});
    assert.ok(!('quebec-s102' in (v1.body as Record<string, unknown>)));
  });

  it('lists the S-102 surfaces and serves only their files', async () => {
    const list = await call(v1Handlers.get('get /resources/charts/:identifier/datasets'), {
      identifier: 'quebec-s102'
    });
    const body = list.body as {
      product: string;
      catalogue: string;
      runtime: unknown;
      datasets: { name: string; edition: number; issueDate: string; file: string }[];
    };
    assert.strictEqual(body.product, 'S-102');
    assert.strictEqual(body.catalogue, 'catalogue');
    assertRuntimeFrom(body.runtime, 'quebec-s102', 'datasets');
    assert.deepStrictEqual(
      body.datasets.map((d) => [d.name, d.edition, d.issueDate, d.file]),
      [[SURFACE, 16, '2025-10-22', `datasets/${SURFACE}.h5`]]
    );
    const route = v1Handlers.get('get /resources/charts/:identifier/datasets/:file');
    const file = await call(route, { identifier: 'quebec-s102', file: `${SURFACE}.h5` });
    assert.strictEqual(
      file.file,
      fs.realpathSync(path.join(setRoot, 'S-102', 'DATASET_FILES', SURFACE, '16', `${SURFACE}.h5`))
    );
    for (const [identifier, name] of [
      ['quebec-s102', `${CELL}.000`],
      ['quebec-s102', 'CATALOG.XML'],
      ['quebec', `${SURFACE}.h5`]
    ]) {
      const other = await call(route, { identifier, file: name });
      assert.strictEqual(other.status, 404, `${identifier} ${name}`);
    }
    const cellsOfSurfaces = await call(v1Handlers.get('get /resources/charts/:identifier/cells'), {
      identifier: 'quebec-s102'
    });
    assert.strictEqual(cellsOfSurfaces.status, 404);
  });

  it('serves the portrayal catalogue once it is downloaded', async () => {
    const route = v1Handlers.get('get /resources/charts/:identifier/catalogue');
    // A metered link holds the download back, as for other background work.
    publishInternetState('metered');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const before = fetches.callCount();
    const held = await call(route, { identifier: 'quebec' });
    assert.strictEqual(held.status, 503);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(fetches.callCount(), before, 'no download while metered');

    // Online it runs; downloads fail in this test (fetch is offline).
    publishInternetState('online');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(fetches.callCount() > before, 'the held download runs once online');
    const waiting = await call(route, { identifier: 'quebec' });
    assert.strictEqual(waiting.status, 503);
    assert.strictEqual(waiting.headers?.['Retry-After'], '30');
    assert.strictEqual((waiting.body as { status: string }).status, 'downloading');

    const file = path.join(pluginDataDir, 's101-catalogue', 'catalogue.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
    const ready = await call(route, { identifier: 'quebec' });
    assert.strictEqual(ready.file, file);
    assert.strictEqual(ready.type, 'application/json');

    // Each HDF5 product has its own catalogue.
    const surfaces = await call(route, { identifier: 'quebec-s102' });
    assert.strictEqual(surfaces.status, 503);
    const s102 = path.join(pluginDataDir, 's102-catalogue', 'catalogue.json');
    fs.mkdirSync(path.dirname(s102), { recursive: true });
    fs.writeFileSync(s102, '{}');
    assert.strictEqual((await call(route, { identifier: 'quebec-s102' })).file, s102);

    const unknown = await call(route, { identifier: 'nope' });
    assert.strictEqual(unknown.status, 404);
  });
  it('records a packed catalogue it could not record at first, without downloading it again', async () => {
    const route = v1Handlers.get('get /resources/charts/:identifier/catalogue');
    const dir = path.join(pluginDataDir, 's101-catalogue');
    fs.rmSync(dir, { recursive: true, force: true });
    const packedBy = path.join(dir, 'packed-by');
    fs.mkdirSync(packedBy, { recursive: true });
    fetches.mockImplementation((input) =>
      Promise.resolve(
        new Response(
          (input instanceof Request ? input.url : String(input)).endsWith('portrayal_catalogue.xml')
            ? '<portrayalCatalogue><rules><ruleFile><fileName>main.lua</fileName><fileType>Rule</fileType></ruleFile></rules></portrayalCatalogue>'
            : 'return 1'
        )
      )
    );
    // The build logs that the catalogue is ready once its marker attempt is over.
    const logged = mock.method(console, 'log', () => undefined);
    const built = () =>
      logged.mock.calls.some((c) =>
        String(c.arguments[0]).includes('S-101 portrayal catalogue ready')
      );
    publishInternetState('online');
    await call(route, { identifier: 'quebec' });
    try {
      await until(built);
    } finally {
      logged.mock.restore();
    }
    assert.ok(fs.statSync(packedBy).isDirectory(), 'the first marker attempt failed');
    const downloads = fetches.callCount();
    assert.strictEqual(
      (await call(route, { identifier: 'quebec' })).file,
      path.join(dir, 'catalogue.json')
    );

    fs.rmSync(packedBy, { recursive: true });
    // Asked again as a plotter would: the ask just before may still be recording.
    await until(async () => {
      await call(route, { identifier: 'quebec' });
      return fs.existsSync(packedBy) && fs.statSync(packedBy).size > 0;
    });
    assert.ok(fs.statSync(packedBy).isFile(), 'recorded through the route');
    assert.strictEqual(fetches.callCount(), downloads, 'not downloaded again');
    fetches.mockImplementation(() => Promise.reject(new TypeError('offline')));
  });

  it("announces the set's S-102 chart with the set when My Charts turns it off and on", async () => {
    const toggle = pluginHandlers.get('post /charts/:chartPath/toggle');
    for (const enabled of [false, true]) {
      announced.length = 0;
      const answer = await call(toggle, { chartPath: 'quebec' }, { enabled });
      assert.strictEqual(answer.status, 200);
      assert.deepStrictEqual(
        announced.sort(),
        [
          ['quebec', !enabled],
          ['quebec-s102', !enabled]
        ],
        `enabled ${String(enabled)}`
      );
    }
  });
  it("announces the set's S-102 chart with the set when it is moved", async () => {
    announced.length = 0;
    const answer = await call(
      pluginHandlers.get('post /move-chart'),
      {},
      { chartPath: 'quebec', targetFolder: 'moved' }
    );
    assert.strictEqual(answer.status, 200);
    assert.deepStrictEqual(announced.sort(), [
      ['quebec', false],
      ['quebec-s102', false]
    ]);
  });

  it("moves the set's S-102 chart when a renamed chart takes or frees its identifier", async () => {
    const fixture = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'test-chart.mbtiles');
    fs.copyFileSync(fixture, path.join(tempDir, 'charts', 'harbour.mbtiles'));
    const rename = pluginHandlers.get('post /rename-chart');
    announced.length = 0;
    let answer = await call(
      rename,
      {},
      {
        chartPath: 'harbour.mbtiles',
        newName: 'quebec-s102.mbtiles'
      }
    );
    assert.strictEqual(answer.status, 200);
    assert.deepStrictEqual(announced.sort(), [
      ['quebec-s102', false],
      ['quebec-s102-2', false]
    ]);
    announced.length = 0;
    answer = await call(
      rename,
      {},
      {
        chartPath: 'quebec-s102.mbtiles',
        newName: 'harbour.mbtiles'
      }
    );
    assert.strictEqual(answer.status, 200);
    assert.deepStrictEqual(announced.sort(), [
      ['harbour', false],
      ['quebec-s102', false],
      ['quebec-s102-2', true]
    ]);
    announced.length = 0;
    answer = await call(pluginHandlers.get('delete /local-charts/:chartPath'), {
      chartPath: 'harbour.mbtiles'
    });
    assert.strictEqual(answer.status, 200);
    assert.deepStrictEqual(announced, [['harbour', true]]);
  });

  it("withdraws the set's S-102 chart with the set when it is deleted, whatever its name", async () => {
    for (const [chartPath, id] of [
      ['moved/quebec', 'quebec'],
      ['sets/constructor', 'constructor']
    ]) {
      announced.length = 0;
      const answer = await call(pluginHandlers.get('delete /local-charts/:chartPath'), {
        chartPath
      });
      assert.strictEqual(answer.status, 200);
      assert.deepStrictEqual(
        announced.sort(),
        [
          [id, true],
          [`${id}-s102`, true]
        ],
        chartPath
      );
    }
  });

  it('tells peer plugins when stopping drops the charts', () => {
    const offer = offered.get('chartsProviderS100') as ChartsProviderS100Api;
    let changes = 0;
    const unsubscribe = offer.onChange(() => {
      changes++;
    });
    plugin.stop?.();
    unsubscribe();
    assert.ok(changes > 0);
    assert.deepStrictEqual(offer.charts(), []);
  });
});
