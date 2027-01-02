import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { watchExchangeCatalogs } from '../dist/utils/catalog-watch.js';

const SETTLE_MS = 50;
const WAIT_MS = 400;
// Only there does the watcher follow each folder by itself.
const LINUX_ONLY = { skip: process.platform !== 'linux' };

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

  it('skips dot folders and follows folders made while watching', async () => {
    const root = path.join(tmp, 'c');
    const hidden = path.join(root, '.cache', 'S100_ROOT');
    fs.mkdirSync(hidden, { recursive: true });
    let calls = 0;
    const stop = watchExchangeCatalogs(
      root,
      () => calls++,
      (m) => assert.fail(m),
      SETTLE_MS
    );
    try {
      await sleep(SETTLE_MS);
      fs.writeFileSync(path.join(hidden, 'CATALOG.XML'), '<x/>');
      await sleep(WAIT_MS);
      assert.strictEqual(calls, 0);
      const hiddenLater = path.join(root, '.later', 'S100_ROOT');
      fs.mkdirSync(hiddenLater, { recursive: true });
      await sleep(SETTLE_MS);
      fs.writeFileSync(path.join(hiddenLater, 'CATALOG.XML'), '<x/>');
      await sleep(WAIT_MS);
      assert.strictEqual(calls, 0);
      const added = path.join(root, 'new', 'S100_ROOT');
      fs.mkdirSync(added, { recursive: true });
      await sleep(SETTLE_MS);
      fs.writeFileSync(path.join(added, 'CATALOG.XML'), '<x/>');
      await sleep(WAIT_MS);
      assert.strictEqual(calls, 1);
    } finally {
      stop();
    }
  });

  it('follows a folder that is replaced, then moved away', LINUX_ONLY, async () => {
    const root = path.join(tmp, 'd');
    const live = path.join(root, 'set');
    const incoming = path.join(root, '.incoming');
    fs.mkdirSync(live, { recursive: true });
    fs.mkdirSync(incoming);
    let calls = 0;
    const stop = watchExchangeCatalogs(
      root,
      () => calls++,
      (m) => assert.fail(m),
      SETTLE_MS
    );
    try {
      await sleep(SETTLE_MS);
      fs.renameSync(live, path.join(root, '.backup'));
      fs.renameSync(incoming, live);
      await sleep(WAIT_MS);
      assert.strictEqual(calls, 1);
      fs.writeFileSync(path.join(live, 'CATALOG.XML'), '<x/>');
      await sleep(WAIT_MS);
      assert.strictEqual(calls, 2);
      fs.renameSync(live, path.join(root, '.trash'));
      await sleep(WAIT_MS);
      assert.strictEqual(calls, 3);
    } finally {
      stop();
    }
  });

  it('stops watching subfolders of a root that ends in a slash', async () => {
    const root = path.join(tmp, 'e') + path.sep;
    const dir = path.join(root, 'S100_ROOT');
    fs.mkdirSync(dir, { recursive: true });
    let calls = 0;
    const stop = watchExchangeCatalogs(
      root,
      () => calls++,
      (m) => assert.fail(m),
      SETTLE_MS
    );
    stop();
    fs.writeFileSync(path.join(dir, 'CATALOG.XML'), '<x/>');
    await sleep(WAIT_MS);
    assert.strictEqual(calls, 0);
  });

  it('reports a new folder it cannot watch', LINUX_ONLY, async (t) => {
    const root = path.join(tmp, 'f');
    fs.mkdirSync(root);
    const messages: string[] = [];
    const stop = watchExchangeCatalogs(
      root,
      () => undefined,
      (m) => messages.push(m),
      SETTLE_MS
    );
    t.mock.method(fs, 'watch', () => {
      throw Object.assign(new Error('no watches left'), { code: 'ENOSPC' });
    });
    try {
      fs.mkdirSync(path.join(root, 'new'));
      await sleep(WAIT_MS);
      assert.strictEqual(messages.length, 1);
    } finally {
      stop();
    }
  });

  it('goes on when a folder is gone before it is watched', LINUX_ONLY, async (t) => {
    const root = path.join(tmp, 'g');
    const gone = path.join(root, 'a');
    const set = path.join(root, 'b');
    fs.mkdirSync(gone, { recursive: true });
    fs.mkdirSync(set);
    const watch = fs.watch;
    t.mock.method(fs, 'watch', (...args: Parameters<typeof fs.watch>) => {
      if (args[0] === gone) {
        fs.rmdirSync(gone);
      }
      return watch(...args);
    });
    let calls = 0;
    const stop = watchExchangeCatalogs(
      root,
      () => calls++,
      (m) => assert.fail(m),
      SETTLE_MS
    );
    try {
      fs.writeFileSync(path.join(set, 'CATALOG.XML'), '<x/>');
      await sleep(WAIT_MS);
      assert.strictEqual(calls, 1);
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
