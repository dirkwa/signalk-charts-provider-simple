import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { watchExchangeCatalogs } from '../dist/utils/catalog-watch.js';

const SETTLE_MS = 50;
const WAIT_MS = 400;

describe('watchExchangeCatalogs', () => {
  let tmp: string;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-watch-'));
  });

  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('calls back once after a burst of catalog writes in a subfolder', async () => {
    const dir = path.join(tmp, 'a', 'S100_ROOT');
    fs.mkdirSync(dir, { recursive: true });
    let calls = 0;
    const stop = watchExchangeCatalogs(
      tmp,
      () => calls++,
      (m) => assert.fail(m),
      SETTLE_MS
    );
    try {
      await sleep(SETTLE_MS);
      fs.writeFileSync(path.join(dir, 'CATALOG.XML.tmp'), '<x/>');
      fs.renameSync(path.join(dir, 'CATALOG.XML.tmp'), path.join(dir, 'CATALOG.XML'));
      fs.writeFileSync(path.join(dir, 'CATALOG.XML'), '<y/>');
      await sleep(WAIT_MS);
      assert.strictEqual(calls, 1);
    } finally {
      stop();
    }
  });

  it('ignores files that are not a catalog', async () => {
    const dir = path.join(tmp, 'b');
    fs.mkdirSync(dir, { recursive: true });
    let calls = 0;
    const stop = watchExchangeCatalogs(
      tmp,
      () => calls++,
      (m) => assert.fail(m),
      SETTLE_MS
    );
    try {
      await sleep(SETTLE_MS);
      fs.writeFileSync(path.join(dir, '111TCSK_1_AB.h5'), 'data');
      fs.writeFileSync(path.join(dir, 'chart.mbtiles'), 'data');
      await sleep(WAIT_MS);
      assert.strictEqual(calls, 0);
    } finally {
      stop();
    }
  });

  it('reports a folder it cannot watch and goes on', () => {
    const messages: string[] = [];
    const stop = watchExchangeCatalogs(
      path.join(tmp, 'missing'),
      () => undefined,
      (m) => messages.push(m),
      SETTLE_MS
    );
    stop();
    assert.strictEqual(messages.length, 1);
  });
});
