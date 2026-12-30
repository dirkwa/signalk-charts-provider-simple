/**
 * Tests for the Open Data Charts downloads other plugins ask for around the
 * vessel (`open-data/area-request.ts`).
 */

import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AREA_RETRY_MS,
  BUSY_RETRY_MS,
  INDEX_RETRY_MS,
  type EncAreaRequestResult
} from '../dist/utils/enc-area-request.js';
import {
  createOpenDataAreaRequest,
  joinAreaAnswers,
  MAX_OPEN_DATA_AREA_UNITS,
  OPEN_DATA_AREA_SET_NAME,
  type OpenDataAreaCharts,
  type OpenDataAreaDeps
} from '../dist/utils/open-data/area-request.js';
import type { OpenDataUnit } from '../dist/utils/open-data/index-schema.js';
import { OpenDataSetStore, type OpenDataSetStatus } from '../dist/utils/open-data/sets.js';

type Bbox = [number, number, number, number];
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'open-data-area-'));
after(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const unit = (id: string, bbox: Bbox): OpenDataUnit => ({ id, bbox }) as unknown as OpenDataUnit;
const WEST = unit('z9-1-1', [166, -23, 166.5, -22]);
const EAST = unit('z9-2-1', [166.5, -23, 167, -22]);
const IN_WEST: Bbox = [166.1, -22.6, 166.2, -22.5];
const IN_BOTH: Bbox = [166.4, -22.6, 166.6, -22.5];

describe('open data area requests', () => {
  let n = 0;
  let units: OpenDataUnit[] | null;
  let status: OpenDataSetStatus;
  let busy: boolean;
  let enabled: boolean;
  let running: boolean;
  let allowed: true | string;
  let now: number;
  let started: string[][];
  let refreshed: number;
  let logged: string[];
  let sets: OpenDataSetStore;
  let deps: OpenDataAreaDeps;

  beforeEach(() => {
    const dir = path.join(root, String(n++));
    fs.mkdirSync(dir, { recursive: true });
    units = [WEST, EAST];
    status = 'not_built';
    busy = false;
    enabled = true;
    running = true;
    allowed = true;
    now = 1_000_000;
    started = [];
    refreshed = 0;
    logged = [];
    sets = new OpenDataSetStore(dir);
    sets.acknowledge();
    const charts: OpenDataAreaCharts = {
      index: {
        index: () => (units ? { units } : null),
        refresh: () => {
          refreshed++;
          return Promise.resolve();
        }
      },
      sets,
      isBusy: () => busy,
      decorate: () => ({ status }),
      startBuild: (set) => {
        started.push(set.unitIds);
      }
    };
    deps = {
      enabled: () => enabled,
      charts: () => (running ? charts : null),
      mayDownload: () => allowed,
      stateFile: () => path.join(dir, 'open-data-area.json'),
      now: () => now,
      log: (message) => logged.push(message)
    };
  });

  it('downloads the units reaching the area into one set, which grows along the voyage', () => {
    const request = createOpenDataAreaRequest(deps);
    const first = request(IN_WEST, 'signalk-underkeel');
    assert.strictEqual(first?.started, true);
    assert.strictEqual(first.retryAfterMs, AREA_RETRY_MS);
    assert.deepStrictEqual(started, [['z9-1-1']]);
    assert.match(logged[0] ?? '', /"signalk-underkeel" asked .* added 1 unit/);

    status = 'up_to_date';
    assert.deepStrictEqual(request(IN_WEST, 'x'), {
      accepted: true,
      started: false,
      reason: 'the area is downloaded',
      setId: first.setId
    });
    assert.strictEqual(started.length, 1);

    // After a restart the set is found again by its id, and only the new unit is added.
    const later = createOpenDataAreaRequest(deps)(IN_BOTH, 'x');
    assert.strictEqual(later?.setId, first.setId);
    assert.deepStrictEqual(started[1], ['z9-1-1', 'z9-2-1']);
    assert.deepStrictEqual(
      sets.list().map((s) => [s.name, s.kind]),
      [[OPEN_DATA_AREA_SET_NAME, 'mbtiles']]
    );
  });

  it('starts nothing for a newer version alone', () => {
    const request = createOpenDataAreaRequest(deps);
    request(IN_WEST, 'x');
    status = 'update_available';
    now += AREA_RETRY_MS;
    assert.strictEqual(request(IN_WEST, 'x')?.started, false);
    assert.strictEqual(started.length, 1);
  });

  it('does nothing while turned off, stopped or not acknowledged', () => {
    const request = createOpenDataAreaRequest(deps);
    enabled = false;
    assert.strictEqual(request(IN_WEST, 'x'), null);
    enabled = true;
    running = false;
    assert.strictEqual(request(IN_WEST, 'x')?.accepted, false);
    running = true;
    fs.rmSync(path.join(root, String(n - 1), 'open-data-acknowledged.json'));
    const refused = request(IN_WEST, 'x');
    assert.strictEqual(refused?.accepted, false);
    assert.match(refused.reason, /not for navigation/);
    assert.strictEqual(refused.retryAfterMs, BUSY_RETRY_MS);
    assert.deepStrictEqual([started, sets.list()], [[], []]);
  });

  it('refuses what is not an area around a vessel, and says when no chart covers one', () => {
    const request = createOpenDataAreaRequest(deps);
    assert.strictEqual(request([1, 2, 3], 'x')?.accepted, false);
    assert.deepStrictEqual(request([0, 0, 1, 1], 'x'), {
      accepted: true,
      started: false,
      reason: 'none covers the area'
    });
    units = Array.from({ length: MAX_OPEN_DATA_AREA_UNITS + 1 }, (_, i) =>
      unit(`z9-${String(i)}-1`, WEST.bbox as Bbox)
    );
    assert.strictEqual(request(IN_WEST, 'x')?.accepted, false);
    assert.deepStrictEqual([started, sets.list()], [[], []]);
  });

  it('loads the index first, but not on a connection that does not allow it', () => {
    const request = createOpenDataAreaRequest(deps);
    units = null;
    allowed = 'it is metered';
    const held = request(IN_WEST, 'x');
    assert.match(held?.reason ?? '', /not downloaded while it is metered/);
    assert.strictEqual(held?.retryAfterMs, INDEX_RETRY_MS);
    assert.strictEqual(refreshed, 0);
    allowed = true;
    assert.strictEqual(request(IN_WEST, 'x')?.retryAfterMs, INDEX_RETRY_MS);
    assert.strictEqual(refreshed, 1);
    assert.deepStrictEqual(started, []);
  });

  it('waits for the connection, and starts at the next request once it allows', () => {
    const request = createOpenDataAreaRequest(deps);
    allowed = 'it is metered';
    const held = request(IN_WEST, 'x');
    assert.strictEqual(held?.started, false);
    assert.strictEqual(held.retryAfterMs, BUSY_RETRY_MS);
    assert.deepStrictEqual(started, []);
    allowed = true;
    assert.strictEqual(request(IN_WEST, 'x')?.started, true);
    assert.deepStrictEqual(started, [['z9-1-1']]);
  });

  it('starts a failed download again, no sooner than the retry time', () => {
    const request = createOpenDataAreaRequest(deps);
    request(IN_WEST, 'x');
    busy = true;
    assert.strictEqual(request(IN_WEST, 'x')?.retryAfterMs, BUSY_RETRY_MS);
    busy = false;
    now += 1000;
    assert.strictEqual(request(IN_WEST, 'x')?.retryAfterMs, AREA_RETRY_MS - 1000);
    assert.strictEqual(started.length, 1);
    now += AREA_RETRY_MS;
    assert.strictEqual(request(IN_WEST, 'x')?.started, true);
    assert.strictEqual(started.length, 2);
  });

  it('answers with the error when the set cannot be written', () => {
    const file = path.join(root, String(n - 1), 'file');
    fs.writeFileSync(file, '');
    const request = createOpenDataAreaRequest({
      ...deps,
      stateFile: () => path.join(file, 'open-data-area.json')
    });
    const failed = request(IN_WEST, 'x');
    assert.strictEqual(failed?.accepted, false);
    assert.match(failed.reason, /ENOTDIR|EEXIST|ENOENT/);
    assert.strictEqual(failed.retryAfterMs, BUSY_RETRY_MS);
    assert.deepStrictEqual(started, []);
  });

  it('joins both answers, with the ENC download the one a peer reads as started', () => {
    const enc: EncAreaRequestResult = {
      accepted: false,
      started: false,
      reason: 'off',
      retryAfterMs: 500
    };
    assert.strictEqual(joinAreaAnswers(enc, null), enc);
    assert.deepStrictEqual(
      joinAreaAnswers(enc, {
        accepted: true,
        started: true,
        reason: 'downloading the area',
        setId: 'open',
        retryAfterMs: 900
      }),
      {
        accepted: true,
        started: false,
        reason: 'off; Open Data Charts: downloading the area',
        retryAfterMs: 500
      }
    );
    assert.deepStrictEqual(
      joinAreaAnswers(
        { accepted: true, started: false, reason: 'none' },
        { accepted: true, started: false, reason: 'none covers the area' }
      ),
      { accepted: true, started: false, reason: 'none; Open Data Charts: none covers the area' }
    );
  });
});
