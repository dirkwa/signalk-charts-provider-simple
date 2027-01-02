/**
 * Standalone test harness that serves the chart-provider frontend with a
 * mock backend.  Lets Playwright drive the UI without booting a real
 * SignalK server: the routes the frontend calls are stubbed here, the
 * static `public/` tree is served as-is, and tests interact with the
 * mock state via test-only `__mock` endpoints to drive scenarios.
 *
 * Why a custom harness vs a real signalk-server: speed + scope.  Real
 * SignalK boots in ~5–10s and requires plugin-config-data layouts on
 * disk; this server starts instantly, the mock state is fully in
 * memory, and we can drive UI states (mid-conversion, errored chart,
 * empty list, …) directly from a test without coordinating with a
 * real conversion pipeline.
 *
 * Serves the page and the API at the same paths the real SignalK does
 * (`PAGE_PATH` and `/plugins/signalk-charts-provider-simple/`), so the
 * frontend's `API_BASE` URLs resolve unchanged.
 */

import express from 'express';
import { PAGE_PATH } from './page-path.js';
import path from 'path';
import { fileURLToPath } from 'url';
import type { Request, Response } from 'express';

// ESM equivalent of CommonJS `__dirname` — resolved from the module URL.
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Mock state.  Each top-level key is what the corresponding REST
// endpoint returns.  Tests overwrite via PUT /__mock/state, partial
// updates merge; full reset via POST /__mock/reset.
interface CatalogStatusMock {
  status: 'ok' | 'error' | 'incompatible' | 'never';
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  httpStatus: number | null;
  message: string | null;
}

interface MockState {
  registry: {
    file: string;
    label: string;
    category: string;
    chartCount: number | null;
    cachedAt: string | null;
  }[];
  // Status surfaced with the registry; tests set this to drive the
  // offline / incompatible-catalog messages.
  catalogStatus: CatalogStatusMock;
  // Attribution block returned with the registry, as the catalog provides it.
  sources: unknown;
  // Curated online charts, and which ones have .onlinechart.json files.
  online: unknown[];
  onlineAdded: Record<string, string[]>;
  // Bodies POSTed to /online-charts, so specs can assert what the UI sent.
  onlineAddRequests: unknown[];
  // Area downloads of online charts kept offline, and what the server keeps.
  areaJobs: unknown[];
  keptTiles: { tiles: number; bytes: number };
  // The boat's position for "Near me" (null: none known).
  position: { latitude: number; longitude: number } | null;
  // When set, POST /catalog-registry/refresh swaps the registry to this (and
  // optionally a new status) — lets a test script a refresh outcome.
  refreshRegistry: MockState['registry'] | null;
  refreshStatus: CatalogStatusMock | null;
  installed: Record<
    string,
    { catalogFile: string; zipfile_datetime_iso8601: string; installedAt: string }
  >;
  converting: Record<string, true>;
  conversions: Record<string, { status: string; message: string; log: string[] }>;
  catalogs: Record<
    string,
    {
      fetchedAt: string;
      catalogFile: string;
      header: { title: string };
      charts: {
        number: string;
        title: string;
        format: string;
        zipfile_location: string;
        zipfile_datetime_iso8601: string;
        urlClassification?: { supported: boolean; format: string; label: string };
      }[];
    }
  >;
  localCharts: {
    charts: {
      relativePath: string;
      name: string;
      folder: string;
      enabled: boolean;
      folderEnabled?: boolean;
      downloading?: boolean;
      converting?: boolean;
    }[];
    folders: string[];
    folderStates?: Record<string, { enabled: boolean; effectiveEnabled: boolean }>;
    basePath: string;
  };
  downloadJobs: {
    id: string;
    url: string;
    status: string;
    progress: number;
    downloadedBytes: number;
    error?: string;
  }[];
  catalogUpdates: {
    chartNumber: string;
    catalogFile: string;
    title: string;
    installedDate: string;
    availableDate: string;
    downloadUrl: string;
    installedFolder: string;
  }[];
  // When set, POST /catalog/download responds with this HTTP status and an
  // error body so tests can exercise the update-failure path.
  downloadFailStatus: number | null;
  // When set, POST /online-charts answers with this status and an HTML
  // body, like a proxy error page.
  onlineAddFailStatus: number | null;
  // The shared ENC store: GET /enc-store answers with it, and each
  // collection's cells by id; DELETEs are recorded.
  encStore: { root: string; keepEncCells: boolean; collections: { id: string }[] };
  encStoreCells: Record<string, unknown[]>;
  encStoreDeleted: string[];
  // WFS Data tab: GET /wfs answers this, with the sources posted added.
  wfs: { sources: (WfsSourceMock & { stats: unknown })[] } & Record<string, unknown>;
  // What /skServer/loginStatus answers: who the page thinks is signed in.
  loginStatus: Record<string, unknown>;
}

interface WfsSourceMock {
  url: string;
  name?: string;
  answersByBox?: boolean;
  answerMargin?: number;
  idProperty?: string;
}

// As the plugin does, a source whose rule changes keeps nothing of what it kept before.
const sameRule = (a: WfsSourceMock, b: WfsSourceMock): boolean =>
  (a.answersByBox ?? false) === (b.answersByBox ?? false) &&
  (a.answerMargin ?? 0) === (b.answerMargin ?? 0) &&
  (a.idProperty ?? '') === (b.idProperty ?? '');

const okStatus: CatalogStatusMock = {
  status: 'ok',
  lastAttemptAt: null,
  lastSuccessAt: null,
  httpStatus: 200,
  message: null
};

const initialState: MockState = {
  registry: [],
  catalogStatus: okStatus,
  sources: null,
  online: [],
  onlineAdded: {},
  onlineAddRequests: [],
  areaJobs: [],
  keptTiles: { tiles: 0, bytes: 0 },
  position: null,
  refreshRegistry: null,
  refreshStatus: null,
  installed: {},
  converting: {},
  conversions: {},
  catalogs: {},
  localCharts: {
    charts: [],
    folders: ['/'],
    folderStates: { '/': { enabled: true, effectiveEnabled: true } },
    basePath: '/tmp/charts'
  },
  downloadJobs: [],
  catalogUpdates: [],
  downloadFailStatus: null,
  onlineAddFailStatus: null,
  encStore: { root: '/data/enc-store', keepEncCells: false, collections: [] },
  encStoreCells: {},
  encStoreDeleted: [],
  wfs: {
    enabled: true,
    running: true,
    maxAgeDays: 30,
    limitBytes: 1024 * 1024 * 1024,
    store: { fileBytes: 0, usedBytes: 0 },
    sources: []
  },
  loginStatus: { status: 'notLoggedIn', authenticationRequired: false }
};

let state: MockState = structuredClone(initialState);

export function startMockServer(
  port: number
): Promise<{ url: string; close: () => Promise<void> }> {
  // Resolve `public/` once.  Compiled mock-server lives at
  // `dist-e2e/e2e/mock-server.js`; `public/` is two levels up at the
  // repo root.
  const publicDir = path.resolve(__dirname, '..', '..', 'public');

  const app = express();
  app.use(express.json({ limit: '10mb' }));

  const PLUGIN_BASE = '/plugins/signalk-charts-provider-simple';

  // Routes hang off an express.Router instead of the bare `app` for two
  // reasons: it's the same shape a real Signal K plugin uses (the
  // server hands plugins a Router via registerWithRouter), and it
  // sidesteps the SignalK plugin-CI `app.<verb>(...)` lint rule that
  // would otherwise (correctly) flag a real plugin doing this — but
  // false-positive on this test harness, which IS a server, not a
  // plugin.
  const router = express.Router();

  // ---- Test-only mock control endpoints --------------------------------
  // POST /__mock/reset → clear state to initialState
  router.post('/__mock/reset', (_req: Request, res: Response) => {
    state = structuredClone(initialState);
    res.json({ ok: true });
  });
  // PUT /__mock/state → shallow-merge body into state.  Top-level keys
  // are replaced wholesale; nested objects are NOT deep-merged
  // (a request that sets `conversions: { '2': … }` fully replaces
  // `state.conversions`).  Tests that need to add to a nested map
  // should read state out via the GET endpoints first or send the
  // complete map.  Kept shallow on purpose — deep-merge surprises
  // are worse than the explicit replace.
  router.put('/__mock/state', (req: Request, res: Response) => {
    state = { ...state, ...(req.body as Partial<MockState>) };
    res.json({ ok: true });
  });

  // ---- Frontend REST stubs ---------------------------------------------
  router.get('/skServer/loginStatus', (_req, res) => {
    res.json(state.loginStatus);
  });

  // The frontend hits these at API_BASE.  Each returns whatever the
  // current mock state says; the test sets state ahead of time.
  router.get(`${PLUGIN_BASE}/local-charts`, (_req, res) => {
    res.json(state.localCharts);
  });

  // ENC Charts tab: no chart sets and no ENC index, so the tab draws an
  // empty map; the shared ENC store comes from the mock state.
  router.get(`${PLUGIN_BASE}/custom-catalogs/enc-index`, (_req, res) => {
    res.json({ status: { status: 'never', message: null }, fetchedAt: null, index: null });
  });
  router.get(`${PLUGIN_BASE}/custom-catalogs`, (_req, res) => {
    res.json([]);
  });
  router.get(`${PLUGIN_BASE}/enc-store`, (_req, res) => {
    res.json({ apiVersion: 1, ...state.encStore });
  });
  router.get(`${PLUGIN_BASE}/enc-store/:collection`, (req, res) => {
    const id = req.params.collection;
    const collection = state.encStore.collections.find((c) => c.id === id);
    if (!collection) {
      res.status(404).json({ error: 'ENC collection not found' });
      return;
    }
    res.json({ ...collection, cells: state.encStoreCells[id] ?? [] });
  });
  router.delete(`${PLUGIN_BASE}/enc-store/:collection`, (req, res) => {
    const id = req.params.collection;
    state.encStoreDeleted.push(id);
    state.encStore = {
      ...state.encStore,
      collections: state.encStore.collections.filter((c) => c.id !== id)
    };
    res.json({ success: true });
  });

  router.get(`${PLUGIN_BASE}/wfs`, (_req, res) => {
    res.json(state.wfs);
  });
  router.post(`${PLUGIN_BASE}/wfs/sources`, (req, res) => {
    const body = req.body as { url: string; name?: string };
    state.wfs = { ...state.wfs, sources: [...state.wfs.sources, { ...body, stats: null }] };
    res.json({ success: true, source: body });
  });
  router.put(`${PLUGIN_BASE}/wfs/sources`, (req, res) => {
    const body = req.body as WfsSourceMock;
    const was = state.wfs.sources.find((s) => s.url === body.url);
    if (!was) {
      res.status(404).json({ success: false, error: 'No WFS server of that URL is kept' });
      return;
    }
    state.wfs = {
      ...state.wfs,
      sources: state.wfs.sources.map((s) =>
        s === was ? { ...body, stats: sameRule(was, body) ? was.stats : null } : s
      )
    };
    res.json({ success: true, source: body });
  });
  // DELETE /wfs/sources?url= removes a source; /wfs/data deletes what it kept, or all without url.
  router.delete(`${PLUGIN_BASE}/wfs/:what`, (req, res) => {
    const url = typeof req.query.url === 'string' ? req.query.url : undefined;
    const sources =
      req.params.what === 'sources'
        ? state.wfs.sources.filter((s) => s.url !== url)
        : state.wfs.sources.map((s) =>
            url === undefined || s.url === url ? { ...s, stats: null } : s
          );
    state.wfs = { ...state.wfs, sources };
    res.json({ success: true });
  });

  // POST /folders/toggle → flip a folder's enabled flag and cascade the
  // effective state to descendant folders and their charts, mirroring the
  // real plugin's ancestor-aware semantics closely enough for UI tests.
  router.post(`${PLUGIN_BASE}/folders/toggle`, (req, res) => {
    const { folderPath, enabled } = req.body as { folderPath?: string; enabled?: boolean };
    if (!folderPath || typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'folderPath and enabled required' });
      return;
    }
    const folderStates = (state.localCharts.folderStates ??= {});
    const prior = folderStates[folderPath] ?? { enabled: true, effectiveEnabled: true };
    folderStates[folderPath] = { ...prior, enabled };
    // Recompute effective state from the raw flag of every ancestor, same
    // as the real plugin's isFolderPathEnabled() — the requested flag alone
    // is wrong when a parent folder is itself disabled.
    const isPathEnabled = (folder: string): boolean => {
      if (folder === '/') {
        return true;
      }
      let prefix = '';
      for (const segment of folder.split('/')) {
        prefix = prefix === '' ? segment : `${prefix}/${segment}`;
        if (!folderStates[prefix]?.enabled) {
          return false;
        }
      }
      return true;
    };
    for (const [folder, folderState] of Object.entries(folderStates)) {
      folderState.effectiveEnabled = isPathEnabled(folder);
    }
    let chartsAffected = 0;
    for (const chart of state.localCharts.charts) {
      const nextEnabled = isPathEnabled(chart.folder);
      if ((chart.folderEnabled ?? true) !== nextEnabled) {
        chartsAffected++;
      }
      chart.folderEnabled = nextEnabled;
    }
    res.json({
      success: true,
      message: `Folder ${enabled ? 'enabled' : 'disabled'}`,
      folderPath,
      enabled,
      chartsAffected
    });
  });

  router.get(`${PLUGIN_BASE}/catalog-registry`, (_req, res) => {
    res.json({
      registry: state.registry,
      installed: state.installed,
      converting: state.converting,
      catalogStatus: state.catalogStatus,
      sources: state.sources,
      online: state.online,
      onlineAdded: state.onlineAdded,
      position: state.position
    });
  });

  router.post(`${PLUGIN_BASE}/catalog-registry/refresh`, (_req, res) => {
    // Apply the scripted refresh outcome, if a test set one.
    if (state.refreshRegistry !== null) {
      state.registry = state.refreshRegistry;
    }
    if (state.refreshStatus !== null) {
      state.catalogStatus = state.refreshStatus;
    }
    res.json({
      registry: state.registry,
      installed: state.installed,
      converting: state.converting,
      catalogStatus: state.catalogStatus,
      sources: state.sources,
      online: state.online,
      onlineAdded: state.onlineAdded,
      position: state.position
    });
  });

  router.get(`${PLUGIN_BASE}/vessel-position`, (_req, res) => {
    res.json({ position: state.position });
  });

  router.post(`${PLUGIN_BASE}/online-charts`, (req, res) => {
    const body = req.body as { catalogId: string; folder: string };
    state.onlineAddRequests.push(body);
    if (state.onlineAddFailStatus !== null) {
      res.status(state.onlineAddFailStatus).type('html').send('<html>Bad Gateway</html>');
      return;
    }
    const relativePath = `${body.folder}/${body.catalogId}.onlinechart.json`;
    (state.onlineAdded[body.catalogId] ??= []).push(relativePath);
    res.json({ success: true, relativePath });
  });

  router.post(`${PLUGIN_BASE}/online-charts/custom`, (req, res) => {
    const body = req.body as { name: string; folder: string; chart: { type: string; url: string } };
    if (body.chart.type === 'tilelayer' && !body.chart.url.includes('{')) {
      res.status(400).json({
        success: false,
        error: 'A tile URL needs {z}, {x} and {y}, or {bbox} or {bbox_3857}'
      });
      return;
    }
    res.json({ success: true, relativePath: `${body.folder}/${body.name}.onlinechart.json` });
  });

  // Offline-area routes for online charts kept offline: a download starts
  // and stays running, so the dialog shows its progress.
  router.get(`${PLUGIN_BASE}/online-area-downloads`, (_req, res) => {
    res.json({ jobs: state.areaJobs });
  });

  // The real server counts a drawn area's tiles; here each corner stands for ten.
  router.post(`${PLUGIN_BASE}/online-charts/:chartId/area-tiles`, (req, res) => {
    const { polygon } = req.body as { polygon: number[][] };
    res.json({ tiles: polygon.length * 10 });
  });

  router.post(`${PLUGIN_BASE}/online-charts/:chartId/area-download`, (req, res) => {
    const body = req.body as { minzoom: number; maxzoom: number };
    const job = {
      id: `job-${String(state.areaJobs.length + 1)}`,
      chartId: req.params.chartId,
      status: 'running',
      total: 400,
      done: 100,
      fetched: 100,
      failed: 0,
      minzoom: body.minzoom,
      maxzoom: body.maxzoom
    };
    state.areaJobs.push(job);
    res.status(202).json({ success: true, job });
  });

  router.delete(`${PLUGIN_BASE}/online-area-downloads/:jobId`, (req, res) => {
    const job = (state.areaJobs as { id: string; status: string }[]).find(
      (j) => j.id === req.params.jobId
    );
    if (!job) {
      res.status(404).json({ success: false });
      return;
    }
    job.status = 'cancelled';
    res.json({ success: true });
  });

  router.get(`${PLUGIN_BASE}/online-charts/:chartId/offline`, (_req, res) => {
    res.json(state.keptTiles);
  });

  router.delete(`${PLUGIN_BASE}/online-charts/:chartId/offline`, (_req, res) => {
    state.keptTiles = { tiles: 0, bytes: 0 };
    res.json({ success: true });
  });

  router.get(`${PLUGIN_BASE}/catalog/:file`, (req, res) => {
    const file = decodeURIComponent(req.params.file);
    const cat = state.catalogs[file];
    if (!cat) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(cat);
  });

  // Converting charts already on the server: a path ending in /missing is
  // refused as the real route refuses a path that does not exist.
  router.post(`${PLUGIN_BASE}/convert-local`, (req, res) => {
    const body = req.body as { type: string; path: string };
    if (body.path.endsWith('/missing')) {
      res.status(400).json({
        success: false,
        error: `${body.path} does not exist on the Signal K server`
      });
      return;
    }
    const chartNumber = path.basename(body.path);
    state.conversions[chartNumber] = { status: 'converting', message: 'Exporting...', log: [] };
    res.json({ success: true, chartNumber, looseFiles: 2, zips: 1, unreadableZips: 0 });
  });

  router.post(`${PLUGIN_BASE}/convert-cancel/:chartNumber`, (req, res) => {
    const { chartNumber } = req.params;
    if (state.conversions[chartNumber]?.status !== 'converting') {
      res.json({ success: true, message: 'Nothing running' });
      return;
    }
    state.conversions[chartNumber] = { status: 'failed', message: 'Conversion cancelled', log: [] };
    res.json({ success: true, message: 'Cancellation requested' });
  });

  router.get(`${PLUGIN_BASE}/catalog-s57-status`, (_req, res) => {
    res.json({
      conversionAvailable: true,
      conversionEngine: 'wasm',
      conversionEnginePreference: 'wasm',
      converter: 'built-in GDAL (WebAssembly, gdal3.js 2.8.1)',
      wasmConverter: 'gdal3.js 2.8.1',
      containerRuntimeAvailable: false,
      containerRuntimeVersion: null,
      podmanAvailable: true,
      conversions: state.conversions
    });
  });

  router.get(`${PLUGIN_BASE}/catalog-updates`, (_req, res) => {
    res.json(state.catalogUpdates);
  });

  router.get(`${PLUGIN_BASE}/download-jobs`, (_req, res) => {
    res.json(state.downloadJobs);
  });

  // POST /catalog/download → kick off a "download".  Test scenarios push
  // a download job into state ahead of time and assert the UI behaves;
  // alternatively the test calls this endpoint directly and checks
  // state was mutated.
  router.post(`${PLUGIN_BASE}/catalog/download`, (req, res) => {
    const { chartNumber } = req.body as { chartNumber?: string };
    if (!chartNumber) {
      res.status(400).json({ error: 'chartNumber required' });
      return;
    }
    if (state.downloadFailStatus !== null) {
      res.status(state.downloadFailStatus).json({ error: 'mock download failure' });
      return;
    }
    const jobId = `mock-${chartNumber}-${Date.now()}`;
    state.downloadJobs.push({
      id: jobId,
      url: '',
      status: 'in_progress',
      progress: 0,
      downloadedBytes: 0
    });
    res.json({ ok: true, jobId });
  });

  app.use(router);

  // ---- Static assets ----------------------------------------------------
  // The frontend's index.html links css/js relative to the page.
  app.use(PAGE_PATH, express.static(publicDir));
  // Some files are referenced without the plugin prefix (legacy).
  app.use(express.static(publicDir));

  return new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1', () => {
      // Successful listen: detach the error listener so a later
      // server-lifecycle error doesn't try to reject an already-resolved
      // promise (and so a one-shot `EADDRINUSE` after a re-listen
      // doesn't get swallowed silently elsewhere).
      server.off('error', reject);
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const url = `http://127.0.0.1:${actualPort}${PAGE_PATH}`;
      resolve({
        url,
        close: () =>
          new Promise<void>((closeResolve, closeReject) => {
            server.close((err) => {
              if (err) {
                closeReject(err);
              } else {
                closeResolve();
              }
            });
          })
      });
    });
    // EADDRINUSE etc. surface as 'error' events on the server object.
    // Without this listener Node would crash with an unhandled error
    // and the Promise would never settle.
    server.on('error', reject);
  });
}

// Standalone entry: `node e2e/mock-server.js` (compiled) starts the
// harness on PORT (default 4567) and stays running. Used by the
// playwright `webServer` config. ESM equivalent of CommonJS
// `require.main === module`: compare process.argv[1] to the module URL.
const isMainModule =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMainModule) {
  const port = Number(process.env.PORT ?? '4567');
  void startMockServer(port).then(({ url }) => {
    console.log(`mock chart-provider frontend ready at ${url}`);
  });
}
