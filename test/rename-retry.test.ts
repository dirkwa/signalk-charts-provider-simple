import { describe, it } from 'node:test';
import assert from 'node:assert';

import { renameHeldFile, RENAME_ATTEMPTS } from '../dist/utils/rename-retry.js';

const held = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: operation not permitted, rename`), { code });

function failing(times: number, code = 'EPERM'): { rename: () => void; calls: () => number } {
  let calls = 0;
  return {
    rename: () => {
      calls++;
      if (calls <= times) {
        throw held(code);
      }
    },
    calls: () => calls
  };
}

describe('renameHeldFile', () => {
  it('on Windows, renames once the file is let go', () => {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      const fake = failing(2, code);
      renameHeldFile('a', 'b', { platform: 'win32', rename: fake.rename, delayMs: 0 });
      assert.strictEqual(fake.calls(), 3);
    }
  });

  it('on Windows, gives up after its attempts', () => {
    const fake = failing(Infinity);
    assert.throws(
      () => renameHeldFile('a', 'b', { platform: 'win32', rename: fake.rename, delayMs: 0 }),
      { code: 'EPERM' }
    );
    assert.strictEqual(fake.calls(), RENAME_ATTEMPTS);
  });

  it('does not retry other errors, nor on other platforms', () => {
    const missing = failing(1, 'ENOENT');
    assert.throws(
      () => renameHeldFile('a', 'b', { platform: 'win32', rename: missing.rename, delayMs: 0 }),
      { code: 'ENOENT' }
    );
    assert.strictEqual(missing.calls(), 1);
    const linux = failing(1);
    assert.throws(
      () => renameHeldFile('a', 'b', { platform: 'linux', rename: linux.rename, delayMs: 0 }),
      { code: 'EPERM' }
    );
    assert.strictEqual(linux.calls(), 1);
  });
});
