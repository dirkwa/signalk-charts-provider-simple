/**
 * The work folder (work-dir.ts) is in the chart folder only for the
 * WebAssembly toolchain and a chart folder on another disk. The plugin
 * serves its charts without it.
 */

import { after, describe, it, mock } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Plugin, ResourceProvider } from '@signalk/server-api';
import type { ExtendedServerAPI } from '../dist/types.js';
import pluginFactoryDefault from '../dist/index.js';
import { downloadManager } from '../dist/utils/download-manager.js';
import { cacheHome, pickWorkDir, WORK_DIR_NAME } from '../dist/utils/work-dir.js';

const FIXTURES = path.join(import.meta.dirname, '..', 'test', 'fixtures');
const pluginFactory = pluginFactoryDefault as unknown as (app: ExtendedServerAPI) => Plugin;

after(() => {
  downloadManager.removeAllListeners();
});

const cases = [
  {
    name: 'WebAssembly, chart folder on another disk',
    engine: 'wasm',
    chartDev: 2,
    inChartFolder: true
  },
  { name: 'WebAssembly, same disk', engine: 'wasm', chartDev: 1, inChartFolder: false },
  {
    name: 'container, chart folder on another disk',
    engine: 'container',
    chartDev: 2,
    inChartFolder: false
  }
] as const;

describe('pickWorkDir', () => {
  const dataDir = path.resolve('data');

  for (const { name, engine, chartDev, inChartFolder } of cases) {
    it(name, () => {
      const chartPath = path.resolve('charts');
      const deviceOf = (dir: string): number => (dir === chartPath ? chartDev : 1);

      assert.strictEqual(
        pickWorkDir(dataDir, chartPath, engine, deviceOf, () => false),
        inChartFolder ? path.join(chartPath, WORK_DIR_NAME) : dataDir
      );
    });
  }

  it('is absolute for a relative chart folder', () => {
    assert.strictEqual(
      pickWorkDir(
        dataDir,
        './charts',
        'wasm',
        (dir) => (dir === dataDir ? 1 : 2),
        () => false
      ),
      path.resolve('charts', WORK_DIR_NAME)
    );
  });

  it('is the data dir for a chart folder in memory, whose SD card is not mounted', () => {
    assert.strictEqual(
      pickWorkDir(
        dataDir,
        'charts',
        'wasm',
        (dir) => (dir === dataDir ? 1 : 2),
        () => true
      ),
      dataDir
    );
  });
});

describe('cacheHome', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-home-'));
  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const homes: { name: string; data?: string[]; work?: string[]; expected: 'data' | 'work' }[] = [
    { name: 'a new cache goes in the work folder', expected: 'work' },
    { name: 'one in the data dir stays there', data: ['tiles'], expected: 'data' },
    { name: 'an empty one in the data dir does not count', data: [], expected: 'work' },
    {
      name: 'an empty one in the work folder does not count',
      data: ['tiles'],
      work: [],
      expected: 'data'
    },
    {
      name: 'of two, the one in the work folder is used',
      data: ['tiles'],
      work: ['tiles'],
      expected: 'work'
    }
  ];
  for (const [i, { name, data, work, expected }] of homes.entries()) {
    it(name, () => {
      const dirs = {
        data: path.join(root, String(i), 'data'),
        work: path.join(root, String(i), 'work')
      };
      for (const [dir, files] of [
        [dirs.data, data],
        [dirs.work, work]
      ] as const) {
        if (files) {
          fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
          for (const file of files) {
            fs.writeFileSync(path.join(dir, 'cache', file), 'x');
          }
        }
      }
      assert.strictEqual(cacheHome('cache', dirs.data, dirs.work), dirs[expected]);
    });
  }
});

describe('start', () => {
  for (const usable of [true, false]) {
    it(`serves the charts ${usable ? 'with' : 'without'} a work folder, and uses an old cache`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-dir-'));
      const dataDir = path.join(root, 'plugin-config-data', 'signalk-charts-provider-simple');
      const chartPath = path.join(root, 'charts');
      const oldCache = path.join(dataDir, 'land-index');
      const leftover = path.join(dataDir, 'convert-local-a1B2c3');
      fs.mkdirSync(oldCache, { recursive: true });
      // Left by a build cut short: start removes it from the cache it uses.
      fs.writeFileSync(path.join(oldCache, 'land.sqlite.building'), 'x');
      const emptyWfsStore = path.join('wfs-cache', 'wfs.sqlite');
      fs.mkdirSync(path.join(dataDir, 'wfs-cache'));
      fs.writeFileSync(path.join(dataDir, emptyWfsStore), '');
      fs.mkdirSync(leftover);
      fs.mkdirSync(chartPath);
      fs.copyFileSync(
        path.join(FIXTURES, 'test-chart.mbtiles'),
        path.join(chartPath, 'test-chart.mbtiles')
      );
      if (!usable) {
        // As on a full disk, mkdir fails.
        fs.writeFileSync(path.join(chartPath, WORK_DIR_NAME), 'a file, not a folder');
      }
      const statSync = fs.statSync;
      mock.method(fs, 'statSync', (...args: Parameters<typeof fs.statSync>) => {
        const stats = statSync(...args);
        return stats && String(args[0]).startsWith(chartPath)
          ? Object.assign(stats, { dev: -1 })
          : stats;
      });

      const app = {
        config: { configPath: root, ssl: false, version: '2.0.0', getExternalPort: () => 3000 },
        debug: () => {},
        error: () => {},
        setPluginStatus: () => {},
        getDataDirPath: () => dataDir,
        handleMessage: () => {},
        subscriptionmanager: { subscribe: () => {}, unsubscribe: () => {} }
      } as unknown as ExtendedServerAPI;
      const registered = new Promise<ResourceProvider>((resolve, reject) => {
        app.registerResourceProvider = resolve;
        app.setPluginError = (message) => {
          reject(new Error(message));
        };
      });
      const plugin = pluginFactory(app);
      try {
        plugin.start({ chartPath }, () => {});
        const { methods } = await registered;
        assert.deepStrictEqual(Object.keys(await methods.listResources({})), ['test-chart']);
        assert.ok(!fs.existsSync(leftover));
        assert.deepStrictEqual(fs.readdirSync(oldCache), []);
        const newStore = path.join(chartPath, WORK_DIR_NAME, 'enc-store');
        assert.strictEqual(fs.existsSync(newStore), usable);
        const newWfsStore = path.join(chartPath, WORK_DIR_NAME, emptyWfsStore);
        for (let i = 0; usable && i < 40 && !fs.existsSync(newWfsStore); i++) {
          await sleep(50);
        }
        assert.strictEqual(fs.existsSync(newWfsStore), usable);
      } finally {
        plugin.stop?.();
        mock.restoreAll();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });
  }
});
