import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  OWNER_MARKER,
  TidalCurrentsFeed,
  boxAround,
  datasetName,
  isTidalCurrentsHandle,
  forecastGroups,
  suggestedRes,
  type Bbox,
  type TidalCurrentsHandle
} from '../dist/utils/tidal-currents-s100.js';
import { readExchangeSets } from '../dist/utils/s100-exchange-set.js';

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>
  ) {
    super(`status ${String(status)}`);
  }
}

interface Call {
  box: Bbox;
  opts: Record<string, unknown>;
}

type Group = { layout: 'grid' | 'stations'; depth?: number };

function fakeHandle(
  groups: Group[],
  answer?: (call: Call) => void
): {
  handle: TidalCurrentsHandle;
  calls: Call[];
  etags: Map<string, string>;
} {
  const calls: Call[] = [];
  const etags = new Map<string, string>();
  const handle = {
    apiVersion: 1 as const,
    coverage: () =>
      Promise.resolve({
        files: [
          ...groups.map((g) => ({
            product: 'S-111',
            layout: g.layout,
            depth: g.depth === undefined ? null : { depth: g.depth }
          })),
          { product: 'S-104', layout: 'grid' as const, verticalDatum: 23 }
        ]
      }),
    s111: (box: Bbox, opts: Record<string, unknown> = {}) => {
      const call = { box, opts };
      calls.push(call);
      answer?.(call);
      const fileName = `S111_tidal-currents_${String(opts.layout)}_${opts.depth === undefined ? 'surface' : String(opts.depth)}_merged_abc.h5`;
      const etag = etags.get(fileName) ?? 'W/"s111-1"';
      if (opts.ifNoneMatch === etag) {
        return Promise.resolve({ notModified: true as const, etag, fileName });
      }
      return Promise.resolve({
        notModified: false as const,
        etag,
        fileName,
        pipeTo: async (w: NodeJS.WritableStream) => {
          await new Promise<void>((resolve, reject) => {
            w.on('error', reject);
            w.end(Buffer.from(`${fileName} ${etag}`), () => {
              resolve();
            });
          });
        },
        destroy: () => undefined
      });
    }
  };
  return { handle: handle as unknown as TidalCurrentsHandle, calls, etags };
}

const NOUMEA = { latitude: -22.27, longitude: 166.44 };
const log = { debug: () => undefined, error: () => undefined };

describe('tidal currents feed', () => {
  let tmp: string;
  let dir: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tidal-currents-'));
    dir = path.join(tmp, 'tidal-currents');
  });

  afterEach(() => {
    for (const feed of feeds) {
      feed.stop();
    }
    feeds = [];
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  let feeds: TidalCurrentsFeed[] = [];
  const feedAt = (position: { latitude: number; longitude: number } | null) => {
    const feed = new TidalCurrentsFeed({ dir, radiusNm: 60, position: () => position, log });
    feeds.push(feed);
    return feed;
  };
  // The first round starts on a timer as soon as the handle appears.
  const started = async (feed: TidalCurrentsFeed, handle: TidalCurrentsHandle) => {
    feed.connect(handle);
    await sleep(20);
    await feed.settled();
    return feed;
  };

  it('places one file per S-111 group with a catalog the loader reads', async () => {
    const { handle, calls } = fakeHandle([{ layout: 'grid' }, { layout: 'stations', depth: 5 }]);
    await started(feedAt(NOUMEA), handle);
    assert.deepStrictEqual(
      calls.map((c) => c.opts.layout),
      ['grid', 'stations']
    );
    assert.strictEqual(calls[1].opts.depth, 5);
    assert.ok(fs.existsSync(path.join(dir, OWNER_MARKER)));
    const sets = await readExchangeSets(dir);
    const s111 = sets?.datasets.find((set) => set.product === 'S-111');
    assert.deepStrictEqual(s111?.datasets.map((d) => d.file).sort(), [
      '111TCSK_tidal-currents_grid_surface_merged_abc.h5',
      '111TCSK_tidal-currents_stations_5_merged_abc.h5'
    ]);
  });

  it('asks with the ETag and keeps a file that did not change', async () => {
    const { handle, calls } = fakeHandle([{ layout: 'grid' }]);
    const feed = await started(feedAt(NOUMEA), handle);
    const file = path.join(dir, '111TCSK_tidal-currents_grid_surface_merged_abc.h5');
    const before = fs.statSync(file).mtimeMs;
    await feed.runOnce();
    assert.strictEqual(calls[1].opts.ifNoneMatch, 'W/"s111-1"');
    assert.strictEqual(fs.statSync(file).mtimeMs, before);
  });

  it('leaves the catalog alone when no file changed', async () => {
    const { handle } = fakeHandle([{ layout: 'grid' }]);
    const feed = await started(feedAt(NOUMEA), handle);
    const catalog = path.join(dir, 'CATALOG.XML');
    const before = fs.statSync(catalog).mtimeMs;
    await sleep(20);
    await feed.runOnce();
    assert.strictEqual(fs.statSync(catalog).mtimeMs, before);
  });

  it('removes partial downloads a stop left behind', async () => {
    const { handle } = fakeHandle([{ layout: 'grid' }]);
    const feed = await started(feedAt(NOUMEA), handle);
    const partial = path.join(dir, '.111TCSK_tidal-currents_grid_old_merged_abc.h5.tmp');
    fs.writeFileSync(partial, 'x');
    await feed.runOnce();
    assert.ok(!fs.existsSync(partial));
    assert.ok(fs.existsSync(path.join(dir, OWNER_MARKER)));
  });

  it('asks again after the delay a 503 names', async () => {
    let busy = true;
    const { handle, calls } = fakeHandle([{ layout: 'grid' }], () => {
      if (busy) {
        busy = false;
        throw new ApiError(503, { retryAfterSec: 0.05 });
      }
    });
    const feed = new TidalCurrentsFeed({
      dir,
      radiusNm: 60,
      position: () => NOUMEA,
      log,
      roundMs: 60_000
    });
    feeds.push(feed);
    await started(feed, handle);
    assert.strictEqual(calls.length, 1);
    await sleep(150);
    await feed.settled();
    assert.strictEqual(calls.length, 2);
    assert.ok(fs.existsSync(path.join(dir, '111TCSK_tidal-currents_grid_surface_merged_abc.h5')));
  });

  it('asks again with the checked stride of a 413', async () => {
    const { handle, calls } = fakeHandle([{ layout: 'grid' }], (call) => {
      if (call.opts.res === undefined) {
        throw new ApiError(413, { suggestion: [{ res: 2 }] });
      }
    });
    await started(feedAt(NOUMEA), handle);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[1].opts.res, 2);
    assert.ok(fs.existsSync(path.join(dir, '111TCSK_tidal-currents_grid_surface_merged_abc.h5')));
  });

  it('leaves out a group that answers 404 and removes its old file', async () => {
    let empty = false;
    const { handle } = fakeHandle([{ layout: 'grid' }, { layout: 'stations' }], (call) => {
      if (empty && call.opts.layout === 'stations') {
        throw new ApiError(404, { error: 'nothing in the box' });
      }
    });
    const feed = await started(feedAt(NOUMEA), handle);
    assert.ok(
      fs.existsSync(path.join(dir, '111TCSK_tidal-currents_stations_surface_merged_abc.h5'))
    );
    empty = true;
    await feed.runOnce();
    assert.ok(
      !fs.existsSync(path.join(dir, '111TCSK_tidal-currents_stations_surface_merged_abc.h5'))
    );
    assert.ok(fs.existsSync(path.join(dir, '111TCSK_tidal-currents_grid_surface_merged_abc.h5')));
    const catalog = fs.readFileSync(path.join(dir, 'CATALOG.XML'), 'utf8');
    assert.ok(!catalog.includes('stations'));
  });

  it('places the S-104 file on the chart datum and runs again on a change event', async () => {
    const base = fakeHandle([{ layout: 'grid' }]);
    const levels: Record<string, unknown>[] = [];
    let changed: (() => void) | undefined;
    const handle = {
      ...base.handle,
      s104: (box: Bbox, opts: Record<string, unknown> = {}) => {
        levels.push(opts);
        return base.handle.s111(box, { layout: 'grid', depth: 0 }).then((r) => ({
          ...r,
          fileName: 'S104_tidal-currents_grid_lat_merged_9a.h5'
        }));
      },
      onChange: (listener: () => void) => {
        changed = listener;
        return () => {
          changed = undefined;
        };
      }
    } as unknown as TidalCurrentsHandle;
    await started(feedAt(NOUMEA), handle);
    assert.strictEqual(levels.length, 1);
    assert.strictEqual(levels[0].verticalDatum, 23);
    const sets = await readExchangeSets(dir);
    assert.deepStrictEqual(sets?.datasets.map((set) => set.product).sort(), ['S-104', 'S-111']);
    assert.ok(changed);
    changed();
    await sleep(20);
    await feeds[0].settled();
    assert.strictEqual(levels.length, 2);
  });

  it('runs one round after change events that come during a download', async () => {
    const base = fakeHandle([{ layout: 'grid' }]);
    let release: (() => void) | undefined;
    let changed: (() => void) | undefined;
    const handle = {
      ...base.handle,
      s111: async (box: Bbox, opts: Record<string, unknown> = {}) => {
        const result = await base.handle.s111(box, opts);
        if (result.notModified || base.calls.length > 1) {
          return result;
        }
        return {
          ...result,
          pipeTo: async (w: NodeJS.WritableStream) => {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            await result.pipeTo(w);
          }
        };
      },
      onChange: (listener: () => void) => {
        changed = listener;
        return () => undefined;
      }
    } as unknown as TidalCurrentsHandle;
    const feed = feedAt(NOUMEA);
    feed.connect(handle);
    await sleep(20);
    assert.ok(release && changed);
    changed();
    await sleep(10);
    changed();
    await sleep(10);
    release();
    await sleep(20);
    await feed.settled();
    await sleep(20);
    await feed.settled();
    assert.strictEqual(base.calls.length, 2);
    assert.ok(fs.existsSync(path.join(dir, '111TCSK_tidal-currents_grid_surface_merged_abc.h5')));
  });

  it('writes nothing into a folder it did not make', async () => {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'mine.txt'), 'x');
    const { handle, calls } = fakeHandle([{ layout: 'grid' }]);
    await started(feedAt(NOUMEA), handle);
    assert.strictEqual(calls.length, 0);
    assert.deepStrictEqual(fs.readdirSync(dir), ['mine.txt']);
  });

  it('does nothing without a position', async () => {
    const { handle, calls } = fakeHandle([{ layout: 'grid' }]);
    await started(feedAt(null), handle);
    assert.strictEqual(calls.length, 0);
    assert.ok(!fs.existsSync(dir));
  });
});

describe('tidal currents helpers', () => {
  it('recognises the handle by apiVersion and methods', () => {
    assert.ok(isTidalCurrentsHandle({ apiVersion: 1, coverage: () => 0, s111: () => 0 }));
    assert.ok(!isTidalCurrentsHandle({ apiVersion: 1 }));
    assert.ok(!isTidalCurrentsHandle(null));
  });

  it('groups S-111 files by layout and depth and takes S-104 on a chart datum', () => {
    const groups = forecastGroups(
      {
        files: [
          { product: 'S-111', layout: 'grid', depth: null },
          { product: 'S-111', layout: 'stations', depth: { depth: 10 } },
          { product: 'S-104', layout: 'grid', verticalDatum: 3 },
          { product: 'S-104', layout: 'grid', verticalDatum: 23 }
        ]
      },
      true
    );
    assert.deepStrictEqual(groups, [
      { key: 'S-111:grid:surface', product: 'S-111', opts: { layout: 'grid' } },
      { key: 'S-111:stations:10', product: 'S-111', opts: { layout: 'stations', depth: 10 } },
      { key: 'S-104:23', product: 'S-104', opts: { verticalDatum: 23 } }
    ]);
  });

  it('leaves S-104 out when the plugin cannot write it', () => {
    const groups = forecastGroups(
      { files: [{ product: 'S-104', layout: 'grid', verticalDatum: 3 }] },
      false
    );
    assert.deepStrictEqual(groups, []);
  });

  it('takes only a checked stride from a 413', () => {
    assert.strictEqual(suggestedRes({ suggestion: [{ res: 3 }] }), 3);
    assert.strictEqual(suggestedRes({ bound: { res: 3 } }), undefined);
    assert.strictEqual(suggestedRes(undefined), undefined);
  });

  it('names the files as S-111 datasets', () => {
    assert.strictEqual(
      datasetName('S111_tidal-currents_stations_2.5_merged_0f1e.h5'),
      '111TCSK_tidal-currents_stations_2-5_merged_0f1e.h5'
    );
    assert.strictEqual(datasetName('111ABCD_x.h5'), '111ABCD_x.h5');
    assert.strictEqual(
      datasetName('S104_tidal-currents_grid_lat_merged_9a.h5', 'S-104'),
      '104TCSK_tidal-currents_grid_lat_merged_9a.h5'
    );
  });

  it('makes a box that runs east across 180', () => {
    const box = boxAround({ latitude: -17, longitude: 179.5 }, 60);
    assert.ok(box.west > box.east);
    assert.ok(Math.abs(box.north - -16) < 1e-9 && Math.abs(box.south - -18) < 1e-9);
  });
});
