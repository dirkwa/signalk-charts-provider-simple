import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { RequestHandler } from 'express';

const require = createRequire(import.meta.url);

/**
 * Where the S-100 browser runtime is served: under the webapp's own path,
 * which every user who may read the server can open, apart from any chart,
 * so a plotter loads its modules once whatever charts it draws.
 */
export const S100_RUNTIME_PATH = '/signalk-charts-provider-simple/s100-runtime';

/**
 * The `runtime` of an S-100 chart's cell or dataset list: the
 * `@dirkwa/s-100` modules this plugin packs its catalogues with, for a
 * plotter to draw with (`url` holds `runtime.json` and one `<module>.js`
 * per module). `api` is the library's major version.
 */
export interface S100Runtime {
  api: number;
  version: string;
  url: string;
}

export interface InstalledRuntime {
  dir: string;
  runtime: S100Runtime;
}

interface RuntimeManifest {
  api: number;
  version: string;
}

const isManifest = (value: unknown): value is RuntimeManifest =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as RuntimeManifest).api === 'number' &&
  typeof (value as RuntimeManifest).version === 'string';

/** The runtime of the installed library, or null for a release without one. */
export const findS100Runtime = (
  resolve: (id: string) => string = require.resolve
): InstalledRuntime | null => {
  let file: string;
  try {
    file = resolve('@dirkwa/s-100/runtime/runtime.json');
  } catch {
    return null;
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!isManifest(manifest)) {
    return null;
  }
  return {
    dir: path.dirname(file),
    runtime: {
      api: manifest.api,
      version: manifest.version,
      url: `${S100_RUNTIME_PATH}/${encodeURIComponent(manifest.version)}/`
    }
  };
};

/**
 * `runtime` as a list in `listDir` names it: its URL relative to the list's,
 * like the list's other URLs, so it also leads to the runtime through a
 * proxy such as Multihelm's to a master.
 */
export const runtimeFor = (runtime: S100Runtime, listDir: string): S100Runtime => ({
  ...runtime,
  url: '../'.repeat(listDir.split('/').filter(Boolean).length) + runtime.url.replace(/^\//, '')
});

// A version's files never change, so a plotter keeps them until the plugin
// brings another version, which has another URL.
const IMMUTABLE = 'public, max-age=31536000, immutable';

/**
 * Serves the runtime's files under `S100_RUNTIME_PATH/<version>/` while
 * `serving()` holds; anything else falls through. Express cannot unmount a
 * handler, so it is mounted once and asks each time.
 */
export const s100RuntimeHandler =
  (installed: InstalledRuntime, serving: () => boolean): RequestHandler =>
  (req, res, next) => {
    const prefix = `/${encodeURIComponent(installed.runtime.version)}/`;
    if (
      !serving() ||
      (req.method !== 'GET' && req.method !== 'HEAD') ||
      !req.path.startsWith(prefix)
    ) {
      next();
      return;
    }
    const file = req.path.slice(prefix.length);
    if (!file) {
      next();
      return;
    }
    // sendFile's root refuses a path that leaves it, and dotfiles.
    res.sendFile(file, { root: installed.dir, headers: { 'Cache-Control': IMMUTABLE } }, (err) => {
      if (!err) {
        return;
      }
      if (res.headersSent) {
        res.destroy();
      } else {
        next();
      }
    });
  };
