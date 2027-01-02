import fs from 'node:fs';
import path from 'node:path';

/** Writers put a set's files in place before its catalog; one rewrite fires several events. */
export const CATALOG_SETTLE_MS = 2000;

const isCatalog = (name: string): boolean => name.toUpperCase() === 'CATALOG.XML';
const inDotFolder = (relative: string): boolean =>
  path
    .dirname(relative)
    .split(path.sep)
    .some((part) => part.length > 1 && part.startsWith('.'));
const isGone = (error: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/**
 * Calls `onChange` once an exchange set catalog (CATALOG.XML) anywhere under
 * `root`, outside dot folders, was written, renamed into place or removed,
 * after `settleMs` without another such change. Plugins that write S-100 sets
 * (signalk-tidal-currents' forecasts) replace them on their own schedule, so
 * the charts follow without a manual refresh. Returns the function that stops
 * watching; a root that cannot be watched, or a watch that fails, is reported
 * once and watching stops.
 */
export function watchExchangeCatalogs(
  root: string,
  onChange: () => void,
  onError: (message: string) => void,
  settleMs = CATALOG_SETTLE_MS
): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopWatching = (): void => undefined;
  const stop = (): void => {
    clearTimeout(timer);
    stopWatching();
  };
  const changed = (): void => {
    clearTimeout(timer);
    timer = setTimeout(onChange, settleMs);
  };
  const fail = (error: Error): void => {
    onError(`Stopped watching ${root} for S-100 catalogs: ${error.message}`);
    stop();
  };
  try {
    const watch = process.platform === 'linux' ? watchEachFolder : watchRecursively;
    stopWatching = watch(root, changed, fail);
  } catch (error) {
    onError(
      `Cannot watch ${root} for S-100 catalogs: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  return stop;
}

type Watch = (root: string, changed: () => void, fail: (error: Error) => void) => () => void;

const watchRecursively: Watch = (root, changed, fail) => {
  const watcher = fs.watch(root, { recursive: true, persistent: false }, (_event, name) => {
    if (name !== null && isCatalog(path.basename(name)) && !inDotFolder(name)) {
      changed();
    }
  });
  watcher.on('error', fail);
  return () => {
    watcher.close();
  };
};

/**
 * On Linux a recursive watch is one inotify watch per folder, dot folders
 * included. A cache in a dot folder can hold thousands of folders, and the
 * kernel limits the watches per user, so this leaves dot folders out.
 */
const watchEachFolder: Watch = (root, changed, fail) => {
  const watchers = new Map<string, fs.FSWatcher>();

  // True when `dir` was watched: a catalog may have gone with it.
  const unwatch = (dir: string): boolean => {
    const wasWatched = watchers.has(dir);
    for (const [watched, watcher] of watchers) {
      if (watched === dir || watched.startsWith(dir + path.sep)) {
        watcher.close();
        watchers.delete(watched);
      }
    }
    return wasWatched;
  };

  // Watches `dir` and the folders below it; true when they hold a catalog.
  const watchTree = (dir: string): boolean => {
    const watcher = fs.watch(dir, { persistent: false }, (event, name) => {
      if (name !== null) {
        entryChanged(event, dir, name);
      }
    });
    watcher.on('error', fail);
    watchers.set(dir, watcher);
    let hasCatalog = false;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        try {
          hasCatalog = watchTree(path.join(dir, entry.name)) || hasCatalog;
        } catch (error) {
          if (!isGone(error)) {
            throw error;
          }
        }
      } else if (isCatalog(entry.name)) {
        hasCatalog = true;
      }
    }
    return hasCatalog;
  };

  const entryChanged = (event: string, dir: string, name: string): void => {
    if (isCatalog(name)) {
      changed();
      return;
    }
    if (event !== 'rename' || name.startsWith('.')) {
      return;
    }
    // A watch follows its folder, not the name: another folder may have it now.
    const full = path.join(dir, name);
    if (unwatch(full)) {
      changed();
    }
    try {
      if (fs.lstatSync(full).isDirectory() && watchTree(full)) {
        changed();
      }
    } catch (error) {
      if (!isGone(error)) {
        fail(error as Error);
      }
    }
  };

  const stop = (): void => {
    for (const watcher of watchers.values()) {
      watcher.close();
    }
    watchers.clear();
  };
  try {
    watchTree(root);
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
};
