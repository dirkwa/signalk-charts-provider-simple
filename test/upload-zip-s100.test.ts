// A ZIP uploaded in My Charts holding an S-100 exchange set is added to the
// chart library as that set, in a folder of its own, once it is checked.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';

import type { Plugin } from '@signalk/server-api';
import type { ExtendedServerAPI } from '../dist/types.js';
import pluginFactoryDefault from '../dist/index.js';
import { downloadManager } from '../dist/utils/download-manager.js';
import { getConvertingCount } from '../dist/utils/catalog-manager.js';
import { s100ArchiveContents, setFolderName, setNameIn } from '../dist/utils/s100-zip-import.js';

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

const CELL = '101AA00TESTCELL1';

/** A catalog listing each file, relative to the catalog's folder, as an S-100 dataset. */
const catalog = (files: string[]): string => `<?xml version="1.0" encoding="UTF-8"?>
<S100XC:S100_ExchangeCatalogue xmlns:S100XC="http://www.iho.int/s100/xc/5.2" xmlns:gco="http://standards.iso.org/iso/19115/-3/gco/1.0" xmlns:gex="http://standards.iso.org/iso/19115/-3/gex/1.0">
  <S100XC:datasetDiscoveryMetadata>
  ${files
    .map(
      (file) => `<S100XC:S100_DatasetDiscoveryMetadata>
      <S100XC:fileName>file:/${file}</S100XC:fileName>
      <S100XC:editionNumber>1</S100XC:editionNumber>
      <S100XC:updateNumber>0</S100XC:updateNumber>
      <S100XC:boundingBox>
        <gex:westBoundLongitude><gco:Decimal>166.0</gco:Decimal></gex:westBoundLongitude>
        <gex:eastBoundLongitude><gco:Decimal>167.0</gco:Decimal></gex:eastBoundLongitude>
        <gex:southBoundLatitude><gco:Decimal>-23.0</gco:Decimal></gex:southBoundLatitude>
        <gex:northBoundLatitude><gco:Decimal>-22.0</gco:Decimal></gex:northBoundLatitude>
      </S100XC:boundingBox>
      <S100XC:productSpecification><S100XC:productIdentifier>${file.startsWith('S-102') ? 'S-102' : 'S-101'}</S100XC:productIdentifier></S100XC:productSpecification>
    </S100XC:S100_DatasetDiscoveryMetadata>`
    )
    .join('\n')}
  </S100XC:datasetDiscoveryMetadata>
</S100XC:S100_ExchangeCatalogue>`;

const entry = (name: string, data = 'cell'): { name: string; data: Buffer } => ({
  name,
  data: Buffer.from(data)
});

/** A set as delivered: CATALOG.XML in S100_ROOT, the cell in S100_ROOT/S-101. */
const deliveredSet = (prefix = ''): { name: string; data: Buffer }[] => [
  entry(`${prefix}S100_ROOT/CATALOG.XML`, catalog([`S-101/${CELL}.000`])),
  entry(`${prefix}S100_ROOT/S-101/${CELL}.000`)
];

describe('ZIP upload of an S-100 exchange set', () => {
  let tempDir: string;
  let chartPath: string;
  let dataDir: string;
  let plugin: Plugin;
  let listCharts: (() => Promise<Record<string, unknown>>) | undefined;
  const handlers = new Map<string, RouteHandler>();

  const upload = async (
    name: string,
    entries: { name: string; data: Buffer }[],
    folder = '/'
  ): Promise<FakeRes> => {
    const handler = handlers.get('put /upload-zip-chunk');
    assert.ok(handler, 'route should be registered');
    const req = Object.assign(Readable.from([storedZip(entries)]), {
      headers: {
        'x-upload-id': `u${String(Date.now())}${String(Math.random()).slice(2, 8)}`,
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

  const leftoverQuarantine = (): string[] => {
    const inProgress = path.join(dataDir, 'in-progress');
    return fs.existsSync(inProgress) ? fs.readdirSync(inProgress) : [];
  };

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-zip-s100-'));
    chartPath = path.join(tempDir, 'charts');
    fs.mkdirSync(path.join(chartPath, 'Pacific'), { recursive: true });
    dataDir = path.join(tempDir, 'plugin-config-data', 'signalk-charts-provider-simple');
    fs.mkdirSync(dataDir, { recursive: true });

    const app = {
      config: { configPath: tempDir, ssl: false, version: '2.0.0', getExternalPort: () => 3000 },
      debug: () => {},
      error: () => {},
      setPluginStatus: () => {},
      setPluginError: () => {},
      getDataDirPath: () => dataDir,
      registerResourceProvider: (provider: {
        methods: { listResources: (q: object) => Promise<Record<string, unknown>> };
      }) => {
        listCharts = () => provider.methods.listResources({});
      },
      handleMessage: () => {},
      getPluginsList: () => Promise.resolve([]),
      getSelfPath: () => undefined,
      subscriptionmanager: { subscribe: () => {}, unsubscribe: () => {} }
    } as unknown as ExtendedServerAPI;

    plugin = pluginFactory(app);
    const router = {
      get: () => router,
      post: (routePath: string, handler: RouteHandler) => {
        handlers.set(`post ${routePath}`, handler);
        return router;
      },
      delete: () => router,
      put: (routePath: string, handler: RouteHandler) => {
        handlers.set(`put ${routePath}`, handler);
        return router;
      }
    } as unknown as PluginRouter;
    plugin.registerWithRouter?.(router);
    plugin.start({ chartPath, wfsProxy: false }, () => {});
    await waitFor(() => listCharts !== undefined, 'resource provider should register');
  });

  after(() => {
    plugin.stop?.();
    downloadManager.removeAllListeners();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('adds a set as delivered, named after the archive, and serves it', async () => {
    const res = await upload('Noumea.zip', deliveredSet(), '/Pacific');
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual((res.body as { exchangeSets: string[] }).exchangeSets, ['Noumea']);
    const cell = path.join(chartPath, 'Pacific', 'Noumea', 'S100_ROOT', 'S-101', `${CELL}.000`);
    assert.ok(fs.existsSync(cell), 'the set keeps its layout');
    assert.ok(listCharts);
    const charts = await listCharts();
    assert.ok('Noumea' in charts, 'the set is served as a chart');
    assert.strictEqual(getConvertingCount(), 0, 'an S-101 cell is not converted as S-57');
    assert.deepStrictEqual(leftoverQuarantine(), []);
  });

  it('names a set zipped in a folder after that folder, keeping its products', async () => {
    const res = await upload('download (3).zip', [
      entry('Lagoon Set/CATALOG.XML', catalog([`S-101/${CELL}.000`, 'S-102/102AA00DEPTHS.h5'])),
      entry(`Lagoon Set/S-101/${CELL}.000`),
      entry('Lagoon Set/S-102/102AA00DEPTHS.h5'),
      entry('__MACOSX/Lagoon Set/._CATALOG.XML'),
      entry('readme.txt')
    ]);
    assert.strictEqual(res.statusCode, 200);
    const body = res.body as { exchangeSets: string[]; skipped: number };
    assert.deepStrictEqual(body.exchangeSets, ['Lagoon Set']);
    assert.strictEqual(body.skipped, 1);
    assert.ok(!fs.existsSync(path.join(chartPath, '__MACOSX')));
    assert.ok(listCharts);
    const charts = await listCharts();
    assert.ok('Lagoon Set' in charts);
    assert.ok('Lagoon Set-s102' in charts);
  });

  it('replaces a set uploaded again under its name', async () => {
    await upload('Again.zip', [...deliveredSet(), entry('S100_ROOT/old.txt')]);
    const res = await upload('Again.zip', deliveredSet());
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual((res.body as { exchangeSets: string[] }).exchangeSets, ['Again']);
    assert.ok(!fs.existsSync(path.join(chartPath, 'Again', 'S100_ROOT', 'old.txt')));
    assert.deepStrictEqual(
      fs.readdirSync(chartPath).filter((f) => f.startsWith('.Again')),
      [],
      'no replaced copy is left behind'
    );
  });

  it('names a set apart from a set of that name in another folder', async () => {
    const first = await upload('Lifou.zip', deliveredSet(), '/Pacific');
    assert.deepStrictEqual((first.body as { exchangeSets: string[] }).exchangeSets, ['Lifou']);
    const res = await upload('Lifou.zip', deliveredSet());
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual((res.body as { exchangeSets: string[] }).exchangeSets, ['Lifou-2']);
    assert.ok(fs.existsSync(path.join(chartPath, 'Pacific', 'Lifou')));
  });

  it('names a set apart from a disabled set of that name', async () => {
    await upload('Ouvea.zip', deliveredSet(), '/Pacific');
    const toggle = handlers.get('post /charts/:chartPath/toggle');
    assert.ok(toggle, 'route should be registered');
    const off = makeRes();
    await toggle(
      { params: { chartPath: encodeURIComponent('Pacific/Ouvea') }, body: { enabled: false } },
      off
    );
    await waitFor(() => off.done, 'toggle should answer');
    assert.ok(listCharts);
    assert.ok(!Object.keys(await listCharts()).includes('Ouvea'));
    const res = await upload('Ouvea.zip', deliveredSet());
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual((res.body as { exchangeSets: string[] }).exchangeSets, ['Ouvea-2']);
  });

  it('names a set apart from a set below a folder that is no tile chart', async () => {
    fs.mkdirSync(path.join(chartPath, 'Group'));
    fs.writeFileSync(path.join(chartPath, 'Group', 'metadata.json'), '{}');
    await upload('Harbour.zip', deliveredSet(), '/Group');
    const res = await upload('Harbour.zip', deliveredSet());
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual((res.body as { exchangeSets: string[] }).exchangeSets, ['Harbour-2']);
  });

  it('names a set apart from a chart below a folder that is no tile chart', async () => {
    fs.mkdirSync(path.join(chartPath, 'Loose'));
    fs.writeFileSync(path.join(chartPath, 'Loose', 'metadata.json'), '{}');
    fs.writeFileSync(path.join(chartPath, 'Loose', 'Quay.mbtiles'), '');
    const res = await upload('Quay.zip', deliveredSet());
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual((res.body as { exchangeSets: string[] }).exchangeSets, ['Quay-2']);
  });

  it('never replaces a folder that is not a set', async () => {
    fs.mkdirSync(path.join(chartPath, 'Mine'));
    fs.writeFileSync(path.join(chartPath, 'Mine', 'notes.txt'), 'keep');
    const res = await upload('Mine.zip', deliveredSet());
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual((res.body as { exchangeSets: string[] }).exchangeSets, ['Mine-2']);
    assert.ok(fs.existsSync(path.join(chartPath, 'Mine', 'notes.txt')));
  });

  it('refuses a set whose catalog names a file the archive does not hold', async () => {
    const res = await upload('Broken.zip', [
      entry('S100_ROOT/CATALOG.XML', catalog([`S-101/${CELL}.000`, 'S-101/101AA00MISSING1.000']))
    ]);
    assert.strictEqual(res.statusCode, 400);
    assert.match(
      (res.body as { error: string }).error,
      /does not hold: 101AA00TESTCELL1\.000, 101AA00MISSING1\.000/
    );
    assert.ok(!fs.existsSync(path.join(chartPath, 'Broken')));
    assert.deepStrictEqual(leftoverQuarantine(), []);
  });

  it('refuses a listed file that is a folder in the archive', async () => {
    const res = await upload('Folder.zip', [
      entry('S100_ROOT/CATALOG.XML', catalog([`S-101/${CELL}.000`])),
      entry(`S100_ROOT/S-101/${CELL}.000/readme.txt`)
    ]);
    assert.strictEqual(res.statusCode, 400);
    assert.match((res.body as { error: string }).error, /does not hold/);
  });

  it('refuses a missing file the served cells leave out', async () => {
    const res = await upload('Gap.zip', [
      entry('CATALOG.XML', catalog([`S-101/${CELL}.000`, `S-101/${CELL}.002`])),
      entry(`S-101/${CELL}.000`)
    ]);
    assert.strictEqual(res.statusCode, 400);
    assert.match((res.body as { error: string }).error, /does not hold: 101AA00TESTCELL1\.002/);
  });

  it('refuses a catalog that lists no dataset it can serve', async () => {
    const res = await upload('Empty.zip', [entry('CATALOG.XML', catalog([]))]);
    assert.strictEqual(res.statusCode, 400);
    assert.match((res.body as { error: string }).error, /lists no S-101/);
    assert.ok(!fs.existsSync(path.join(chartPath, 'Empty')));
  });

  it('refuses S-100 datasets without a CATALOG.XML', async () => {
    const res = await upload('Loose.zip', [entry(`cells/${CELL}.000`)]);
    assert.strictEqual(res.statusCode, 400);
    assert.match((res.body as { error: string }).error, /no CATALOG\.XML/);
    assert.strictEqual(getConvertingCount(), 0);
  });
});

describe('s100ArchiveContents', () => {
  let tempDir: string;
  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 's100-archive-'));
  });
  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const contents = async (names: string[]) => {
    const zip = path.join(tempDir, `${String(Math.random()).slice(2)}.zip`);
    fs.writeFileSync(zip, storedZip(names.map((n) => entry(n))));
    return s100ArchiveContents(zip);
  };

  it('passes over entries that would leave the extraction folder', async () => {
    assert.deepStrictEqual(
      await contents(['/101AA00TESTCELL1.000', '../122AA00AREAS.gml', 'C:/x/CATALOG.XML']),
      { sets: [], datasetsWithoutCatalog: false }
    );
  });

  it('takes the folder above S100_ROOT as the set', async () => {
    assert.deepStrictEqual(await contents(['A/S100_ROOT/CATALOG.XML', 'B/catalog.xml']), {
      sets: ['A', 'B'],
      datasetsWithoutCatalog: false
    });
  });

  it('leaves out a catalog inside another set', async () => {
    assert.deepStrictEqual((await contents(['CATALOG.XML', 'S-101/inner/CATALOG.XML'])).sets, ['']);
  });

  it('does not take S-57 cells for S-101 ones', async () => {
    assert.deepStrictEqual(await contents(['ENC_ROOT/US5MA22M/US5MA22M.000']), {
      sets: [],
      datasetsWithoutCatalog: false
    });
  });

  it('finds S-100 datasets outside any set', async () => {
    assert.strictEqual(
      (await contents(['set/CATALOG.XML', 'other/111AA00CURRENTS.h5'])).datasetsWithoutCatalog,
      true
    );
  });
});

describe('setFolderName and setNameIn', () => {
  it('makes a usable folder name', () => {
    assert.strictEqual(setFolderName('My Set.ZIP'), 'My Set');
    assert.strictEqual(setFolderName('..hidden'), 'hidden');
    assert.strictEqual(setFolderName('a:b'), 'a_b');
    assert.strictEqual(setFolderName('S100_ROOT'), 'S-100');
    assert.strictEqual(setFolderName('.zip'), 'S-100');
    assert.strictEqual(setFolderName('node_modules'), 'S-100');
  });

  it('avoids a chart id the library has elsewhere', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's100-name-'));
    try {
      assert.strictEqual(await setNameIn(dir, 'Bay', new Set(['bay']), []), 'Bay-2');
      assert.strictEqual(await setNameIn(dir, 'Bay', new Set(), []), 'Bay');
      assert.strictEqual(
        await setNameIn(dir, 'Bay', new Set(), [path.join(os.tmpdir(), 'elsewhere', 'Bay')]),
        'Bay-2',
        'another folder holds a set of that name'
      );
      fs.mkdirSync(path.join(dir, 'Notes'));
      fs.writeFileSync(path.join(dir, 'Notes', 'CATALOG.XML'), 'not a catalogue');
      assert.strictEqual(await setNameIn(dir, 'Notes', new Set(), []), 'Notes-2');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
