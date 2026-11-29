import fs from 'fs';

// On Windows a virus scanner or the search indexer can hold a file just
// written or replaced for a moment, and a rename onto or from it fails with
// EPERM, EACCES or EBUSY until it lets go.
const HELD_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
export const RENAME_ATTEMPTS = 10;
export const RENAME_RETRY_DELAY_MS = 100;

const pause = new Int32Array(new SharedArrayBuffer(4));

/** `fs.renameSync`, waiting out a file Windows holds briefly. */
export function renameHeldFile(
  from: string,
  to: string,
  options: {
    platform?: NodeJS.Platform;
    rename?: (from: string, to: string) => void;
    delayMs?: number;
  } = {}
): void {
  const rename = options.rename ?? fs.renameSync;
  const retries = (options.platform ?? process.platform) === 'win32' ? RENAME_ATTEMPTS - 1 : 0;
  for (let attempt = 0; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= retries || code === undefined || !HELD_CODES.has(code)) {
        throw err;
      }
      Atomics.wait(pause, 0, 0, options.delayMs ?? RENAME_RETRY_DELAY_MS);
    }
  }
}
