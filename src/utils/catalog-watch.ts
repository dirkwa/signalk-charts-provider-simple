import fs from 'node:fs';
import path from 'node:path';

/** Writers put a set's files in place before its catalog; one rewrite fires several events. */
export const CATALOG_SETTLE_MS = 2000;

/**
 * Calls `onChange` once an exchange set catalog (CATALOG.XML) anywhere under
 * `root` was written, renamed into place or removed, after `settleMs` without
 * another such change. Plugins that write S-100 sets (signalk-tidal-currents'
 * forecasts) replace them on their own schedule, so the charts follow without
 * a manual refresh. Returns the function that stops watching; a platform or
 * folder that cannot be watched recursively is reported once and not watched.
 */
export function watchExchangeCatalogs(
  root: string,
  onChange: () => void,
  onError: (message: string) => void,
  settleMs = CATALOG_SETTLE_MS
): () => void {
  let timer: NodeJS.Timeout | undefined;
  let watcher: fs.FSWatcher;
  try {
    watcher = fs.watch(root, { recursive: true, persistent: false }, (_event, name) => {
      if (name === null || path.basename(name).toUpperCase() !== 'CATALOG.XML') {
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(onChange, settleMs);
    });
  } catch (error) {
    onError(
      `Cannot watch ${root} for S-100 catalogs: ${error instanceof Error ? error.message : String(error)}`
    );
    return () => undefined;
  }
  watcher.on('error', (error) => {
    onError(`Stopped watching ${root} for S-100 catalogs: ${error.message}`);
    clearTimeout(timer);
    watcher.close();
  });
  return () => {
    clearTimeout(timer);
    watcher.close();
  };
}
