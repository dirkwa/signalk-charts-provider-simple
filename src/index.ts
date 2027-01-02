import type { Path, Plugin, PluginRouter } from '@signalk/server-api';
import { ALARM_METHOD, ALARM_STATE, SKVersion } from '@signalk/server-api';
import { Type, type Static } from 'typebox';
import Busboy from 'busboy';
import fs from 'fs';
import https from 'https';
import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import { closeChartHandle, findCharts, findRepairableCharts } from './charts-loader.js';
import { S101_PRODUCT } from './utils/s100-exchange-set.js';
import { watchExchangeCatalogs } from './utils/catalog-watch.js';
import { fileURLToPath } from 'node:url';
import { S100Catalogue, type CatalogueProduct } from './utils/s100-catalogue.js';
import {
  findS100Runtime,
  runtimeFor,
  S100_RUNTIME_PATH,
  s100RuntimeHandler,
  type S100Runtime
} from './utils/s100-runtime.js';
import type {
  S101CellList,
  S101ExchangeSet,
  DatasetList,
  DatasetExchangeSet
} from './utils/s100-exchange-set.js';
import {
  checkForUpdates,
  classifyUrl,
  getCatalogData,
  getCatalogRegistry,
  getCatalogSources,
  getCatalogStatus,
  getCatalogsWithInstalledCharts,
  getConvertingCharts,
  getConversionSlotsInUse,
  isConversionNameInUse,
  releasePendingConversion,
  reservePendingConversion,
  getInstalledCatalogCharts,
  getOnlineCatalogChart,
  getOnlineCatalogCharts,
  hasCatalog,
  initCatalogManager,
  refreshCatalog,
  refreshCatalogIfStale,
  pruneStaleInstalls,
  removeInstall,
  removeInstallByFilename,
  removeInstallsUnderFolder,
  removeUntrackedInstall,
  renameInstallFilename,
  rollbackInstall,
  setCatalogChangedListener,
  setConvertingState,
  setInstallFilename,
  trackInstall
} from './utils/catalog-manager.js';
import { cleanCatalogTitle } from './utils/catalog-title.js';
import { capabilitiesUrlFor } from './utils/time-dimension.js';
import {
  DEFAULT_RADIUS_NM,
  TIDAL_CURRENTS_FOLDER,
  TIDAL_CURRENTS_PROPERTY,
  TidalCurrentsFeed,
  isTidalCurrentsHandle,
  removeFeedFolder
} from './utils/tidal-currents-s100.js';
import { readVesselPosition } from './utils/vessel-position.js';
import { accessRouter } from './utils/route-access.js';
import { progressWithoutLogs, withoutLog } from './utils/conversion-progress.js';
import { TimeDimensionPoller, type PollTarget } from './utils/time-poller.js';
import { InternetGate, subscribeInternetState } from './utils/internet-state.js';
import {
  chartFileNamesBeside,
  chartIdFromFilename,
  collectChartIds,
  findOnlineChartFiles,
  isOnlineChartFile,
  updateOnlineChartFile,
  readOnlineChartFile,
  writeOnlineChartFile,
  onlineChartEntry,
  isMaskable,
  MASK_LABELS,
  LAND_ATTRIBUTION,
  ChartMaskSchema,
  type ChartMask,
  customChartId,
  CustomOnlineChartSchema,
  customOnlineChartProblem,
  type CustomOnlineChart,
  type OnlineChartResolver
} from './utils/online-charts.js';
import { initChartState, isChartEnabled, setChartEnabled } from './utils/chart-state.js';
import {
  extractS100Sets,
  promoteSet,
  S100ImportError,
  s100ArchiveContents,
  setNameIn,
  exchangeSetDirs
} from './utils/s100-zip-import.js';
import type { PromotedSet, S100ArchiveContents } from './utils/s100-zip-import.js';
import {
  initFolderState,
  isFolderEnabled,
  isFolderPathEnabled,
  setFolderEnabled,
  removeFolderState
} from './utils/folder-state.js';
import { getCpuBudget, setCpuBudget } from './utils/concurrency.js';
import { PLUGIN_OWNER_ID, hasStartedJobs, holdJobsDuring } from './utils/container-jobs.js';
import { getContainerManager, waitForContainerManager } from './utils/container-manager.js';
import {
  backendBuildId,
  chooseConversionBackend,
  CONVERSION_ABORTED_MESSAGE,
  describeBackend,
  getConversionEnginePreference,
  setConversionEnginePreference
} from './utils/conversion-backend.js';
import { MAX_CONVERSION_LOG_LINES, resolveLogTail } from './utils/conversion-log.js';
import { downloadManager } from './utils/download-manager.js';
import { scanAllFolders, scanChartsRecursively } from './utils/file-scanner.js';
import { repairMbtilesMetadata, setMbtilesDisplayName } from './utils/mbtiles-metadata.js';
import { open as openMbtilesReader, type MBTilesReader } from './utils/mbtiles-reader.js';
import { PMTilesReader, pmtilesBounds } from './utils/pmtiles-reader.js';
import { writeChartPathMarker } from './utils/path-marker.js';
import {
  tileCaching,
  tileVersion,
  versionedTileUrl,
  type TileCaching,
  type TileRequest
} from './utils/tile-cache.js';
import { tileJson } from './utils/tilejson.js';
import { getBlankTileReplacement, getOverzoomedTile } from './utils/tile-overzoom.js';
import { getRasterOverzoomedTile } from './utils/raster-overzoom.js';
import { maskedTileCache, overzoomTileCache } from './utils/raster-tile-cache.js';
import {
  deleteLandIndex,
  getLandIndex,
  initLandIndex,
  landIndexState,
  requestLandIndex,
  stopLandIndex
} from './utils/land-index-manager.js';
import { APPROX_DOWNLOAD_BYTES, APPROX_INDEX_BYTES, LAND_SOURCES } from './utils/land-index.js';
import { MaskedTiles, maskedCacheText } from './utils/masked-tiles.js';
import {
  DEFAULT_TILE_REFRESH_DAYS,
  OnlineTileProxy,
  OnlineTileStore,
  httpTileFetcher,
  offlineTileSource,
  allowsAreaDownload,
  areaDownloadLimits,
  tileImageType,
  type AreaDownloadLimits,
  type ExportTerms,
  type OnlineTileSource
} from './utils/online-tile-cache.js';
import {
  AreaDownloader,
  AreaDownloadError,
  MAX_AREA_TILES,
  areaReserveBytes,
  countAreaTiles,
  expectedTileBytes,
  keptCoverage,
  type AreaBbox
} from './utils/online-area-download.js';
import {
  MAX_RING_POINTS,
  normalizeRing,
  ringBbox,
  ringProblem,
  type AreaRing
} from './utils/area-polygon.js';
import { AreaExporter, AreaExportError } from './utils/online-area-export.js';
import { extractMbtilesFromZip, ZipLimitError } from './utils/zip-extract.js';
import {
  arePairWithinBase,
  classifyChartDirAccess,
  hasHostChartsMountEnv,
  isHostMountPath,
  isWithinBase,
  realPathWithin,
  resolveDefaultChartsPath,
  validateChartName
} from './utils/path-safety.js';
import { parsePluginConfig } from './utils/plugin-config-schema.js';
import {
  cleanupQuarantineDir,
  makeQuarantineDir,
  makeUniqueQuarantineDir,
  promoteQuarantine,
  sweepStaleQuarantineDirs
} from './utils/quarantine.js';
import { serialQueue } from './utils/serial-queue.js';
import { parseBody, parseShape } from './utils/rest-validation.js';
import { surfaceChartsToAnnounce } from './utils/open-data/surface-deltas.js';
import { DEFAULT_OPEN_DATA_INDEX_URL } from './utils/open-data/index-manager.js';
import {
  createOpenDataAreaRequest,
  joinAreaAnswers,
  OPEN_DATA_AREA_SET_NAME
} from './utils/open-data/area-request.js';
import { OpenDataCharts, registerOpenDataRoutes } from './utils/open-data/service.js';
import {
  getAllConversionProgress as getAllRncProgress,
  getConversionProgress as getRncProgress,
  initRncConverter,
  processPilotTar,
  processRncLocal,
  processRncZip,
  setConversionFailed as setRncFailed
} from './utils/rnc-converter.js';
import {
  clearConversionProgress as clearS57Progress,
  exportS57CellsToGeoJSON,
  getAllConversionProgress as getAllS57Progress,
  getConversionProgress as getS57Progress,
  initS57Converter,
  processS57Directory,
  processS57Local,
  processS57Zip,
  processShpBasemap,
  setConversionFailed as setS57Failed
} from './utils/s57-converter.js';
import {
  getEncIndex,
  getEncIndexStatus,
  getEncMapPayload,
  initEncIndexManager,
  refreshEncIndex,
  refreshEncIndexIfStale
} from './utils/enc-index-manager.js';
import { resolveChartSet } from './utils/enc-chart-set.js';
import { sweepLeftoverTempDirs } from './utils/temp-dirs.js';
import {
  LocalSourceError,
  convertibleArchiveKind,
  inspectLocalChartSource,
  isBsbChart,
  isS57Cell,
  isS57Update
} from './utils/local-chart-source.js';
import {
  cachedCellSources,
  cachedGeojsonFor,
  cellsDir,
  createStagingDir,
  diskSizeBytes,
  formatMegabytes,
  freeDiskBytes,
  initChartSetCache,
  MIN_FREE_BYTES_FOR_CHART_SET,
  removeSetCache,
  setCacheBytes,
  sweepChartSetCache,
  updateSetCache
} from './utils/chart-set-cache.js';
import { gdalBuildId } from './utils/gdal-wasm.js';
import {
  chartOwner,
  chartSetCollections,
  chartSetOwner,
  collectionOwner,
  collectionState,
  storedCollectionId,
  detachChartCollection,
  ENC_STORE_API_VERSION,
  encStoreRoot,
  getCollection,
  initEncStore,
  isValidCollectionId,
  listCollections,
  listCollectionsWithCells,
  moveChartCollection,
  onEncStoreChange,
  removeCollection,
  removeCollectionOf,
  stageCollection,
  storeCollection,
  storedFilePath,
  sweepEncStore,
  type StagedCollection
} from './utils/enc-store.js';
import {
  appendCatalogLog,
  boxStatesForCatalog,
  clearCatalogCancel,
  clearCatalogProgress,
  createCustomCatalog,
  type CustomCatalog,
  deleteCustomCatalog,
  evaluateFreshness,
  getCatalogDetail,
  getCatalogProgress,
  getCustomCatalog,
  initCustomCatalogManager,
  isCatalogBusy,
  isCatalogCancelRequested,
  isValidCatalogId,
  listCustomCatalogs,
  MAX_CATALOG_MANAGER_LOG_LINES,
  registerCatalogAbort,
  requestCatalogCancel,
  saveCustomCatalog,
  savedCatalogIds,
  CHART_SET_BUILD_REVISION,
  selectedUnitCount,
  setCatalogBusy,
  setCatalogDetail,
  setCatalogFailed,
  setCatalogProgress
} from './utils/custom-catalog-manager.js';
import { downloadAndExtractEncs } from './utils/custom-catalog-download.js';
import { type CellExtent, cellExtents, cellsIn, type EncAreaCell } from './utils/enc-area.js';
import {
  createAreaRequester,
  type EncAreaRequestResult,
  validBbox
} from './utils/enc-area-request.js';

// JSON import with type attribute (NodeNext ESM). package.json's `version`
// is what the marker file records so users can confirm the running build.
import packageJson from '../package.json' with { type: 'json' };
import type { DatasetDefinition } from './utils/multihelm/api.js';
import { chartsDataset } from './utils/multihelm/charts-dataset.js';
import { encDataset } from './utils/multihelm/enc-dataset.js';
import { ChartRefreshQueue, DeletedCharts } from './utils/multihelm/chart-refresh.js';
import { linkMultihelm, type MultihelmLink } from './utils/multihelm/link.js';
import { MasterCharts } from './utils/multihelm/master-charts.js';
import {
  DEFAULT_WFS_MAX_AGE_DAYS,
  refreshWfsSources,
  releaseWfsProxy,
  startWfsProxy,
  WFS_PROPERTY,
  wfsOffer,
  type WfsProxyRunning
} from './utils/wfs-proxy-service.js';
import { S100ChangeHub, S100_PROPERTY, s100ChartsOf } from './utils/s100-offer.js';
import { registerWfsRoutes } from './utils/wfs-routes.js';
import { WfsSourceList } from './utils/wfs-sources.js';
import type {
  ChartProvider,
  ChartsProviderEncGlobal,
  ChartTiles,
  ChartTilesChart,
  ChartsProviderRefreshGlobal,
  DownloadJob,
  EncCollectionStateInfo,
  ExtendedServerAPI,
  NextFunction,
  PluginConfig,
  Request,
  Response,
  S57ConversionOptions,
  SanitizedChart
} from './types.js';
const pluginVersion: string = (packageJson as { version: string }).version;
// A plotter asking for a portrayal catalogue while it downloads tries again after this.
const CATALOGUE_RETRY_S = 30;

// The startup-global 'job-completed' handler is re-registered on every
// start() because its closure captures the current chartPath. Track the
// previous instance (module scope, like downloadManager itself) so
// re-registration removes exactly that handler — a blanket
// removeAllListeners('job-completed') would also strip the per-job
// promotion/cleanup listeners of downloads still running from a prior
// plugin lifecycle, stranding their files in the quarantine.
let globalJobCompletedListener: ((job: DownloadJob) => void) | null = null;

// Single source of truth lives in container-jobs.ts as PLUGIN_OWNER_ID
// (used as the `ownerPluginId` label on every runJob call). The plugin
// id Signal K uses must match exactly so `cleanupOrphanedJobs` reaps
// the right containers — alias rather than duplicate the literal.
const PLUGIN_ID = PLUGIN_OWNER_ID;
// Small enough for the SD card of a Raspberry Pi, large enough for a cruising area at harbour zoom.
const DEFAULT_ONLINE_CACHE_LIMIT_MB = 2048;
const DEFAULT_MASKED_CACHE_LIMIT_MB = 1024;
const DEFAULT_WFS_CACHE_LIMIT_MB = 1024;
// How long after the charts load the chart-directory sweep starts.
const SWEEP_DELAY_MS = 30_000;
// Tile URLs live under the Signal K v1 charts namespace so non-admin
// users (readwrite/readonly) can fetch tiles. Routes under /plugins/* are
// gated by adminAuthenticationMiddleware in the server, which blocks tile
// rendering for non-admin sessions (issue #99). The v1 api namespace is
// only http_authorize-gated, so any authenticated user can read tiles.
const chartTilesPath = `/signalk/v1/api/resources/charts`;

// A download's conversion slot is released when the download ends. One that
// completed has started converting by then: its listener marks the chart
// converting before its first await, within this same event.
// Orphaned helper containers are reaped once per process (see
// discoverContainerRuntime).
let orphanReapDone = false;

for (const event of ['job-completed', 'job-failed', 'job-cancelled'] as const) {
  downloadManager.on(event, (job: DownloadJob) => {
    releasePendingConversion(job.id);
  });
}

const pluginConstructor = (app: ExtendedServerAPI): Plugin => {
  // The library modules S-100 charts are drawn with, served beside the
  // catalogues they packed, so a plotter draws with the same release.
  const s100Runtime = findS100Runtime() ?? undefined;
  const listRuntime = (identifier: string): S100Runtime | undefined =>
    s100Runtime && runtimeFor(s100Runtime.runtime, `${chartTilesPath}/${identifier}/`);
  let s100RuntimeMounted = false;
  let chartProviders: Record<string, ChartProvider> = {};
  let refreshesStarted = 0;
  let refreshInstalled = 0;
  // Bumped by stop(), so a chart scan still running then closes what it
  // opened instead of installing handles nothing will close.
  let lifecycle = 0;
  // A refresh can also start while stopped (a download finishing after
  // stop()); its charts are closed too. False before the first start, where
  // a refresh must still work.
  let stopped = false;
  // The PropertyValues offered to peer plugins, each once per server process (see doStartup).
  const offered = new Set<string>();
  const s100Changes = new S100ChangeHub();
  const resolveOnlineChart: OnlineChartResolver = (catalogId) => getOnlineCatalogChart(catalogId);
  // catalogId → chart-folder paths of its .onlinechart.json files, for the
  // Chart Catalog's "Added" state. The catalog tab polls often, so this is
  // computed once and cleared whenever the chart folder may have changed
  // (every change goes through refreshChartProviders).
  let onlineAddedCache: Record<string, string[]> | null = null;
  // Bumped on every invalidation, so a scan that started before one can't
  // store its now-stale result.
  let onlineAddedGeneration = 0;
  // New charts pick a free chart name and then move into the library; run
  // those steps one at a time, or two finishing together pick the same name
  // and the later one replaces the earlier.
  const promotions = serialQueue();

  /**
   * Move charts staged in `quarantineDir` into `targetDir`. A file of the
   * same name there is replaced; one whose chart id another chart in the
   * library already has is saved under a numbered name, since one id serves
   * one chart. Returns the names the files were saved under, in order.
   */
  const promoteCharts = (
    quarantineDir: string,
    staged: readonly string[],
    targetDir: string
  ): Promise<string[]> =>
    promotions(async () => {
      const basePath = props.chartPath || defaultChartsPath;
      const elsewhere = [...(await collectChartIds(basePath, basePath, targetDir))];
      // Files only: a plain subfolder is no chart, and tile directories are
      // already among the ids collected above.
      const here = (fs.existsSync(targetDir) ? fs.readdirSync(targetDir) : []).filter(
        (entry) => isOnlineChartFile(entry) || /\.(mbtiles|pmtiles)$/i.test(entry)
      );
      const names = chartFileNamesBeside(staged, here, elsewhere);
      staged.forEach((fileName, i) => {
        const free = names[i] ?? fileName;
        if (free !== fileName) {
          fs.renameSync(path.join(quarantineDir, fileName), path.join(quarantineDir, free));
          app.debug(`Saving ${fileName} as ${free}: its chart id is taken`);
        }
      });
      await promoteQuarantine(quarantineDir, names, targetDir);
      return names;
    });

  // Keeps time-varying online charts' timelines current. An update is
  // applied to the served chart in place and announced as a delta; with
  // nothing but `time` changed, plotters absorb it without reloading.
  const timePoller = new TimeDimensionPoller(
    (catalogId, time) => {
      for (const [id, provider] of Object.entries(chartProviders)) {
        if (provider._catalogId === catalogId) {
          if (time) {
            provider.time = time;
          } else {
            delete provider.time;
          }
          emitChartDelta(id, sanitizeProvider(provider, 2));
        }
      }
    },
    (msg) => app.debug(msg),
    undefined,
    undefined,
    () => internet?.mayFetchCharts() ?? true
  );
  // Off between stop() and the next start, so a late refresh (a finished
  // download, say) can't restart polling for a stopped plugin.
  let onlineTimeActive = false;
  let sweepTimer: ReturnType<typeof setTimeout> | null = null;
  let stopCatalogWatch: (() => void) | null = null;
  /** Each S-100 chart as plotters last heard of it, to tell them what changed since. */
  let announcedSets = new Map<string, string>();

  /** A client read these charts: keep their timelines fresh while it does. */
  const touchOnlineTime = (providers: Iterable<ChartProvider>): void => {
    for (const provider of providers) {
      if (provider._catalogId) {
        timePoller.touch(provider._catalogId);
      }
    }
  };

  /**
   * After the served chart map changes: give online charts the timeline
   * already known for them, and poll exactly the time-varying entries now
   * being served.
   */
  const syncOnlineTime = (): void => {
    if (!onlineTimeActive) {
      timePoller.sync([]);
      return;
    }
    const targets = new Map<string, PollTarget>();
    for (const provider of Object.values(chartProviders)) {
      const catalogId = provider._catalogId;
      const entry = catalogId ? resolveOnlineChart(catalogId) : undefined;
      if (!catalogId || !entry?.temporal) {
        continue;
      }
      const time = timePoller.get(catalogId);
      if (time) {
        provider.time = time;
      }
      const { chart, temporal } = entry;
      const layer = chart.layers?.[0];
      if ((chart.type !== 'WMS' && chart.type !== 'WMTS') || !layer) {
        continue;
      }
      // One malformed entry must not stop the others (or blank the charts).
      try {
        targets.set(catalogId, {
          catalogId,
          capabilitiesUrl: temporal.capabilitiesUrl ?? capabilitiesUrlFor(chart.url, chart.type),
          layer,
          window: { kind: temporal.kind, window: temporal.window },
          refreshInterval: temporal.refreshInterval
        });
      } catch (error) {
        app.debug(`time: ${catalogId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    timePoller.sync([...targets.values()]);
  };
  let props: PluginConfig = {
    chartPath: ''
  };

  let catalogUpdateInterval: ReturnType<typeof setInterval> | null = null;
  let openData: OpenDataCharts | null = null;
  let openDataCheckInterval: ReturnType<typeof setInterval> | null = null;
  // signalk-internet's view of the link; null while the plugin is stopped.
  let internet: InternetGate | null = null;
  const catalogues = new Map<CatalogueProduct, S100Catalogue>();
  // Shipped in the npm package (`npm run catalogue:s101`), so S-101 charts draw offline.
  const S101_BUNDLED_CATALOGUE = fileURLToPath(
    new URL('../assets/s101-catalogue', import.meta.url)
  );
  const getCatalogue = (product: CatalogueProduct): S100Catalogue => {
    let catalogue = catalogues.get(product);
    if (!catalogue) {
      catalogue = new S100Catalogue({
        product,
        dataDir: app.getDataDirPath(),
        userAgent: `signalk-charts-provider-simple/${pluginVersion} (+https://github.com/dirkwa/signalk-charts-provider-simple)`,
        bundled: product === 'S-101' ? S101_BUNDLED_CATALOGUE : undefined,
        log: (message) => {
          console.log(`[charts-provider] ${message}`);
        }
      });
      catalogues.set(product, catalogue);
    }
    return catalogue;
  };
  // A plotter draws S-100 charts with their product's portrayal catalogue,
  // so it is fetched as soon as the server has one.
  // The gate each catalogue's download waits on, so that repeated asks queue it once.
  const catalogueQueuedOn = new Map<CatalogueProduct, InternetGate>();
  const requestCatalogue = (product: CatalogueProduct): void => {
    const gate = internet;
    const catalogue = getCatalogue(product);
    if (catalogue.bundled()) {
      if (!catalogue.current() && !catalogue.downloading()) {
        catalogue.ensure().catch(() => undefined);
      }
      return;
    }
    if (
      !gate ||
      catalogue.current() ||
      catalogue.downloading() ||
      catalogueQueuedOn.get(product) === gate
    ) {
      return;
    }
    catalogueQueuedOn.set(product, gate);
    void gate.firstStateKnown().then(() => {
      gate.runWhenBackgroundAllowed(() => {
        catalogueQueuedOn.delete(product);
        catalogue.ensure().catch(() => undefined);
      });
    });
  };
  const syncCatalogues = (): void => {
    const products = new Set<CatalogueProduct>();
    for (const provider of Object.values(chartProviders)) {
      const product = catalogueProduct(provider);
      if (product) {
        products.add(product);
      }
    }
    products.forEach(requestCatalogue);
  };
  let pluginDataDir = '';
  let multihelm: MultihelmLink | null = null;
  let tidalCurrents: TidalCurrentsFeed | null = null;
  let unsubscribeTidalCurrents: (() => void) | null = null;
  let masterCharts: MasterCharts | null = null;
  let unsubscribeEncForMultihelm: (() => void) | null = null;
  let onlineTileStore: OnlineTileStore | null = null;
  let onlineTileProxy: OnlineTileProxy | null = null;
  let maskedTiles: MaskedTiles | null = null;
  let areaDownloader: AreaDownloader | null = null;
  let areaExporter: AreaExporter | null = null;
  let wfsProxy: WfsProxyRunning | null = null;
  let wfsSourceList: WfsSourceList | null = null;
  // The sources outlive a start: the WFS Data tab edits them in the data dir.
  const wfsSources = (): WfsSourceList =>
    (wfsSourceList ??= new WfsSourceList(path.join(app.getDataDirPath(), 'wfs-sources.json')));
  const wfsMaxAgeDays = (): number => props.wfsCacheMaxAgeDays ?? DEFAULT_WFS_MAX_AGE_DAYS;
  const wfsMaxBytes = (): number =>
    (props.wfsCacheLimitMB ?? DEFAULT_WFS_CACHE_LIMIT_MB) * 1024 * 1024;
  let defaultChartsPath = '';
  let serverMajorVersion = 1;

  // The effective default chart directory. When Signal K runs in a container
  // (signalk-universal-installer), the installer can mount a host folder the
  // user shares with other chart apps (OpenCPN/qtVlm/...) and inject its
  // in-container path via SIGNALK_CHARTS_HOST_PATH. When that env is present we
  // default to it instead of the in-data-volume `charts-simple` dir, so a
  // container user gets the shared host folder out of the box with no config —
  // and so the chartPath field is never the free-text foot-gun that pointed at
  // an unmounted host path. A user can still override via the chartPath setting.
  function getDefaultChartsPath(): string {
    if (!defaultChartsPath) {
      pluginDataDir = app.getDataDirPath();
      serverMajorVersion = app.config?.version ? parseInt(app.config.version.split('.')[0], 10) : 1;
      const configBasePath = path.dirname(path.dirname(pluginDataDir));
      const inDataVolumeDefault = path.join(configBasePath, 'charts-simple');
      defaultChartsPath = resolveDefaultChartsPath(
        process.env.SIGNALK_CHARTS_HOST_PATH,
        inDataVolumeDefault
      );
    }
    return defaultChartsPath;
  }

  const plugin: Plugin = {
    id: PLUGIN_ID,
    name: 'Charts Provider Simple',
    schema: () => ({
      title: 'Charts Provider Simple',
      type: 'object',
      properties: {
        chartPath: {
          type: 'string',
          title: 'Chart path',
          description:
            (hasHostChartsMountEnv(process.env.SIGNALK_CHARTS_HOST_PATH)
              ? `Main directory for chart files. Defaults to the shared host charts folder mounted by the installer. ` +
                `Leave this blank to use it; only change it if you know the path is reachable inside the container. `
              : `Main directory for chart files. Defaults to "${getDefaultChartsPath()}". `) +
            `Subfolders will be scanned recursively.`,
          default: getDefaultChartsPath()
        },
        cpuBudget: {
          type: 'string',
          title: 'CPU budget for chart conversion',
          description:
            'How much of the host CPU chart conversion may use. ' +
            '"single-core" keeps Signal K maximally responsive but conversions are slowest. ' +
            '"half" (default) balances conversion speed and Signal K responsiveness. ' +
            '"all" uses every core for fastest single-bundle conversion; Signal K may be sluggish during a conversion.',
          enum: ['single-core', 'half', 'all'],
          default: 'half'
        },
        conversionEngine: {
          type: 'string',
          title: 'Chart conversion engine',
          description:
            '"wasm" (default) converts with the built-in GDAL (WebAssembly) inside Signal K; nothing else is needed. ' +
            '"container" converts with GDAL and tippecanoe in a helper container, through the signalk-container plugin ' +
            'and Docker or Podman. It needs less memory in the Signal K process, for computers with little RAM, ' +
            'and fails a conversion it cannot run.',
          enum: ['wasm', 'container'],
          default: 'wasm'
        },
        onlineCacheLimitMB: {
          type: 'integer',
          title: 'Space for online chart tiles kept offline (MB)',
          description:
            'Online charts that may be kept offline keep every tile a plotter shows. ' +
            'Above this size the tiles kept longest are removed first. ' +
            'Areas downloaded with "Offline area" count towards it but are never removed this way, ' +
            'so with more areas than fit, only the tiles viewed last stay. 0 keeps everything.',
          minimum: 0,
          default: DEFAULT_ONLINE_CACHE_LIMIT_MB
        },
        onlineTileRefreshDays: {
          type: 'integer',
          title: 'Check kept online chart tiles after (days)',
          description:
            'A kept tile older than this is asked for again the next time a plotter shows it or an area download reaches it. ' +
            'Providers that say which version a tile is (ETag or Last-Modified) only send it again when it changed; ' +
            'otherwise it is downloaded again. Without internet, kept tiles are served however old they are.',
          minimum: 1,
          maximum: 365,
          default: DEFAULT_TILE_REFRESH_DAYS
        },
        maskedCacheLimitMB: {
          type: 'integer',
          title: 'Space for masked chart tiles (MB)',
          description:
            'Masked chart versions ("Water only", "Land only") keep each tile once it has been masked, so it is not masked again. ' +
            'Above this size the versions used longest ago lose their masked tiles first; they are made again when needed. ' +
            'A version that alone fills this space keeps what it has and masks newer tiles each time they are shown. ' +
            'The online chart tiles they are made from are not affected. 0 keeps nothing.',
          minimum: 0,
          default: DEFAULT_MASKED_CACHE_LIMIT_MB
        },
        // A `null`-typed field renders as a section header in the admin UI,
        // visually separating this toggle from the CPU-budget setting above.
        _notificationsHeader: {
          type: 'null',
          title: 'Notifications'
        },
        disableUpdateNotifications: {
          type: 'boolean',
          title: 'Disable chart update notifications',
          description:
            'When enabled, suppresses Signal K warn notifications about available chart catalog updates.',
          default: false
        },
        _meteredHeader: {
          type: 'null',
          title: 'Metered connections'
        },
        allowMeteredChartDownloads: {
          type: 'boolean',
          title: 'Download online chart tiles on metered connections',
          description:
            'While the signalk-internet plugin reports a metered connection (for example satellite data billed per GB), ' +
            'online charts show only the tiles already kept on this server, and the plugin checks for nothing on its own. ' +
            'Turn this on to keep fetching (and keeping) online chart tiles on a metered connection. ' +
            'Offline or behind a sign-in page nothing is fetched either way; downloads you start yourself always run.',
          default: false
        },
        multihelmLocalCopy: {
          type: 'boolean',
          title: 'Keep a copy of the charts of the other servers of this boat (Multihelm)',
          description:
            'For boats with several Signal K servers, one per nav station, paired in the Multihelm plugin: this server ' +
            'keeps its own copy of the charts and shared ENC cells of the servers that do the same, and changes, ' +
            'enabled states and deletions on one follow on the others, also on a server that was off. A station with a ' +
            'copy keeps its charts when the others are off, at the cost of the disk space. Off by default. ' +
            'Without Multihelm this setting does nothing.',
          default: false
        },
        multihelmFromMaster: {
          type: 'boolean',
          title: "Show the master's charts (Multihelm)",
          description:
            "On a server that is not the boat's master in the Multihelm plugin: list the master's charts next to this " +
            "server's own, without a copy here. Tiles are read from the master while it is there, through this server, " +
            'so a browser at this station needs no access to the master. A chart this server also has is served from ' +
            'its own copy. On by default; without Multihelm this setting does nothing.',
          default: true
        },
        _encStoreHeader: {
          type: 'null',
          title: 'Shared ENC cells'
        },
        keepEncCells: {
          type: 'boolean',
          title: 'Keep the ENC cells of converted charts',
          description:
            'Keep the S-57 cells of every ENC chart converted from an upload, a folder on the server or the Chart Catalog ' +
            'in the shared ENC store, as delivered, where other plugins such as signalk-underkeel read them. ' +
            'The cells of ENC Charts sets are always shared, without taking extra space. ' +
            'Kept cells take about as much space as the unzipped download; remove them in the ENC Charts tab.',
          default: false
        },
        encAreaDownloads: {
          type: 'boolean',
          title: 'Download the ENC cells around the vessel',
          description:
            'When another plugin such as signalk-underkeel asks for the ENC cells around the vessel, add the free ENC units ' +
            'reaching that area to the chart set "Around the vessel" and download it, so its cells are shared and its chart served. ' +
            'The set only grows along the voyage; edit or delete it in the ENC Charts tab. ' +
            'On a metered, offline or captive internet connection the download waits.',
          default: false
        },
        odcAreaDownloads: {
          type: 'boolean',
          title: 'Download the Open Data Charts around the vessel (not for navigation)',
          description:
            'For waters with no free official ENC: when another plugin such as signalk-underkeel asks for the charts around the vessel, ' +
            `add the Open Data Charts reaching that area to the set "${OPEN_DATA_AREA_SET_NAME}" and download it. ` +
            'Confirm once in the Open Data Charts tab that these charts are not for navigation; until then nothing is downloaded. ' +
            'A unit covers about 40 to 80 km and takes about 50 MB, some up to 300 MB; ' +
            'the first one of a region also brings its overview, up to 180 MB. ' +
            'The set only grows along the voyage; edit or delete it in that tab. ' +
            'On a metered, offline or captive internet connection the download waits.',
          default: false
        },
        _tidalCurrentsHeader: {
          type: 'null',
          title: 'Current forecasts'
        },
        tidalCurrents: {
          type: 'boolean',
          title: 'Current and water level forecasts around the vessel (S-111, S-104)',
          description:
            'While the signalk-tidal-currents plugin runs, keep its current and water level forecasts for the area around the vessel ' +
            `in the chart folder "${TIDAL_CURRENTS_FOLDER}", served as S-100 charts. ` +
            'Files that did not change are not made again. Without that plugin this setting does nothing.',
          default: true
        },
        tidalCurrentsRadiusNm: {
          type: 'integer',
          title: 'Area around the vessel for these forecasts (nm)',
          minimum: 10,
          maximum: 300,
          default: DEFAULT_RADIUS_NM
        },
        _wfsHeader: {
          type: 'null',
          title: 'Local WFS proxy'
        },
        wfsProxy: {
          type: 'boolean',
          title: 'Keep the WFS data other plugins read',
          description:
            'Other plugins on this server read WFS servers through this plugin: each area is downloaded once, ' +
            'kept under the data directory, and read from there again. ' +
            'Add the servers to keep, see what is kept and delete it in the WFS Data tab of the Charts Manager. ' +
            'The proxy listens on this machine alone (127.0.0.1); a plugin reads any WFS not listed directly.',
          default: true
        },
        wfsCacheMaxAgeDays: {
          type: 'integer',
          title: 'Download a kept WFS area again after (days)',
          description:
            'A kept area older than this is downloaded again when it is next read. ' +
            'On a metered, offline or captive internet connection the kept copy is read whatever its age.',
          minimum: 1,
          default: DEFAULT_WFS_MAX_AGE_DAYS
        },
        wfsCacheLimitMB: {
          type: 'integer',
          title: 'Space for kept WFS data (MB)',
          description:
            'Above this size the areas downloaded longest ago are removed first; they are downloaded again when next read. ' +
            '0 keeps everything.',
          minimum: 0,
          default: DEFAULT_WFS_CACHE_LIMIT_MB
        }
      }
    }),
    uiSchema: () => ({}),
    start: (settings) => {
      // Validate the saved config against the TypeBox schema before doing
      // anything with it. Bad shapes show up as a clear plugin error in
      // the admin UI instead of crashing several frames into doStartup.
      let config: PluginConfig;
      try {
        config = parsePluginConfig(settings);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        app.setPluginError(msg);
        return;
      }
      // Signal K does not await start(); run async init in a self-contained
      // promise that handles its own errors so a setPluginError surfaces
      // anything we couldn't recover from.
      if (s100Runtime && app.use && !s100RuntimeMounted) {
        s100RuntimeMounted = true;
        app.use(
          S100_RUNTIME_PATH,
          s100RuntimeHandler(s100Runtime, () => !stopped)
        );
      }
      doStartup(config).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        app.setPluginError(`Startup failed: ${msg}`);
      });
    },
    stop: () => {
      lifecycle++;
      stopped = true;
      if (sweepTimer) {
        clearTimeout(sweepTimer);
        sweepTimer = null;
      }
      setCatalogChangedListener(null);
      stopCatalogWatch?.();
      stopCatalogWatch = null;
      stopMultihelm();
      stopTidalCurrents();
      internet?.stop();
      internet = null;
      resetAreaRequests();
      onlineTimeActive = false;
      timePoller.stop();
      if (catalogUpdateInterval) {
        clearInterval(catalogUpdateInterval);
        catalogUpdateInterval = null;
      }
      if (openDataCheckInterval) {
        clearInterval(openDataCheckInterval);
        openDataCheckInterval = null;
      }
      openData = null;
      // Withdraw the peer-plugin refresh hook and ENC store (see doStartup). The WFS proxy's
      // offer stays, and answers no proxy while none runs.
      delete (globalThis as unknown as ChartsProviderRefreshGlobal).__signalk_chartsProviderRefresh;
      delete (globalThis as unknown as ChartsProviderEncGlobal).__signalk_chartsProviderEnc;
      if (wfsProxy) {
        // Serves on for the start a config save makes, which takes it over.
        releaseWfsProxy(wfsProxy);
        wfsProxy = null;
      }
      // Release sqlite handles: on Windows an open handle keeps the
      // .mbtiles file locked, and Signal K restarts the plugin on every
      // config save, which would otherwise leak the whole map each time.
      closeProviderHandles(Object.values(chartProviders));
      chartProviders = {};
      s100Changes.notify();
      areaDownloader?.cancelAll();
      areaDownloader = null;
      void areaExporter?.stop();
      areaExporter = null;
      stopLandIndex();
      maskedTiles = null;
      onlineTileProxy = null;
      onlineTileStore?.close();
      onlineTileStore = null;
      app.setPluginStatus('stopped');
    },
    registerWithRouter: (router) => {
      registerRoutes(router);
    },
    signalKApiRoutes: (router) => {
      app.debug('** Registering v1 API paths via signalKApiRoutes **');

      // Tile route must be registered BEFORE the metadata route so Express
      // matches /:identifier/:z/:x/:y first. The metadata route's
      // /:identifier only matches single-segment paths, so order is
      // strictly defensive — but keep them in this order anyway.
      // Plain params, which Express 4 and 5 read alike (Express 5 refuses `:z([0-9]+)` at
      // startup); an address that is not a tile goes on to the other routes, as before.
      router.get(
        '/resources/charts/:identifier/:z/:x/:y',
        (req: Request, res: Response, next: NextFunction) => {
          const { identifier, z, x, y } = req.params as Record<string, string>;
          if (![z, x, y].every((n) => /^[0-9]+$/.test(n))) {
            next();
            return;
          }
          const ix = parseInt(x);
          const iy = parseInt(y);
          const iz = parseInt(z);
          const provider = Object.hasOwn(chartProviders, identifier)
            ? chartProviders[identifier]
            : undefined;
          if (!provider) {
            res.sendStatus(404);
            return;
          }
          switch (provider._fileFormat) {
            case 'directory':
              serveTileFromFilesystem(res, provider, iz, ix, iy, tileRequestOf(req));
              return;
            case 'mbtiles':
              serveTileFromMbtiles(res, provider, iz, ix, iy, tileRequestOf(req));
              return;
            case 'pmtiles':
              void serveTileFromPmtiles(res, provider, iz, ix, iy, tileRequestOf(req));
              return;
            case 'online':
              // Streamed online charts are fetched from their provider by
              // the chart plotter; only those kept offline, or whose tile
              // template only the plugin can fill in, come through here.
              if (provider._mask && provider._offlineSource && provider._catalogId && maskedTiles) {
                void serveMaskedTile(
                  res,
                  maskedTiles,
                  provider._catalogId,
                  provider._offlineSource,
                  provider._mask,
                  iz,
                  ix,
                  iy
                );
              } else if (provider._offlineSource && provider._catalogId && onlineTileProxy) {
                void serveOnlineTile(
                  res,
                  onlineTileProxy,
                  provider._keepTiles ? provider._catalogId : null,
                  provider._offlineSource,
                  iz,
                  ix,
                  iy
                );
              } else {
                res.sendStatus(404);
              }
              return;
            case 's101':
            case 'hdf5':
            case 'gml':
              res.sendStatus(404);
              return;
            default:
              console.log(`Unknown chart provider fileformat ${String(provider._fileFormat)}`);
              res.status(500).send();
          }
        }
      );

      // A chart as a TileJSON source for MapLibre and Mapbox GL plotters,
      // with every layer and field of its metadata, which the chart
      // resource leaves out (it lists layer names only).
      router.get('/resources/charts/:identifier/tiles.json', (req: Request, res: Response) => {
        const { identifier } = req.params as Record<string, string>;
        const provider = Object.hasOwn(chartProviders, identifier)
          ? chartProviders[identifier]
          : undefined;
        const doc = provider
          ? tileJson(
              provider,
              versionedTileUrl(
                `${req.protocol}://${req.get('host') ?? 'localhost'}${chartTilesPath}/${encodeURIComponent(identifier)}/{z}/{x}/{y}`,
                chartTileVersion(provider)
              )
            )
          : null;
        if (doc) {
          res.json(doc);
        } else {
          res.status(404).send('Not found');
        }
      });

      // An S-101 chart's URL: its cells, each with the files a plotter
      // loads (the base cell, then its updates in order).
      router.get('/resources/charts/:identifier/cells', (req: Request, res: Response) => {
        const { identifier } = req.params as Record<string, string>;
        const set = Object.hasOwn(chartProviders, identifier)
          ? chartProviders[identifier]._s101
          : undefined;
        if (set) {
          res.json(s101CellList(set, listRuntime(identifier)));
        } else {
          res.status(404).send('Not found');
        }
      });

      // The portrayal catalogue the chart is drawn with, the same for every
      // chart of its product; a plotter asking before it is here queues the
      // download like other background work.
      router.get('/resources/charts/:identifier/catalogue', (req: Request, res: Response) => {
        const { identifier } = req.params as Record<string, string>;
        const product = Object.hasOwn(chartProviders, identifier)
          ? catalogueProduct(chartProviders[identifier])
          : undefined;
        if (!product) {
          res.status(404).send('Not found');
          return;
        }
        const catalogue = getCatalogue(product);
        if (!catalogue.current()) {
          requestCatalogue(product);
        }
        if (!catalogue.ready()) {
          res
            .status(503)
            .set('Retry-After', String(CATALOGUE_RETRY_S))
            .json({ status: 'downloading', error: catalogue.error() });
          return;
        }
        res.type('application/json');
        res.sendFile(catalogue.file, { dotfiles: 'allow' }, (err) => {
          if (!err) {
            return;
          }
          if (res.headersSent) {
            res.destroy();
          } else {
            res.status(404).send('Not found');
          }
        });
      });

      // Only the files the set's catalog lists, by name, never a path.
      // A symbolic link in the set is followed only to a file inside it.
      const serveListedFile = async (
        res: Response,
        set: { root: string; paths: Map<string, string> } | undefined,
        file: string
      ): Promise<void> => {
        const listed = set?.paths.get(file);
        const filePath = set && listed ? await realPathWithin(listed, set.root) : null;
        if (!filePath) {
          res.status(404).send('Not found');
          return;
        }
        res.type('application/octet-stream');
        // The chart folder may sit under ~/.signalk, which send() would
        // refuse as a dotfile; the path comes from the set's catalog.
        res.sendFile(filePath, { dotfiles: 'allow' }, (err) => {
          if (!err) {
            return;
          }
          if (res.headersSent) {
            res.destroy();
          } else {
            res.status(404).send('Not found');
          }
        });
      };

      router.get(
        '/resources/charts/:identifier/cells/:file',
        async (req: Request, res: Response) => {
          const { identifier, file } = req.params as Record<string, string>;
          await serveListedFile(
            res,
            Object.hasOwn(chartProviders, identifier)
              ? chartProviders[identifier]._s101
              : undefined,
            file
          );
        }
      );

      // A dataset product's chart URL (S-102, S-122, …): its datasets, one file each.
      router.get('/resources/charts/:identifier/datasets', (req: Request, res: Response) => {
        const { identifier } = req.params as Record<string, string>;
        const set = Object.hasOwn(chartProviders, identifier)
          ? chartProviders[identifier]._datasets
          : undefined;
        if (set) {
          res.json(datasetList(set, listRuntime(identifier)));
        } else {
          res.status(404).send('Not found');
        }
      });

      router.get(
        '/resources/charts/:identifier/datasets/:file',
        async (req: Request, res: Response) => {
          const { identifier, file } = req.params as Record<string, string>;
          await serveListedFile(
            res,
            Object.hasOwn(chartProviders, identifier)
              ? chartProviders[identifier]._datasets
              : undefined,
            file
          );
        }
      );

      // Online and S-100 charts are v2-only: v1 clients expect a {z}/{x}/{y}
      // tile template in tilemapUrl, and an online chart's URL is a WMS/WMTS
      // endpoint or a style document, an S-100 chart's its file list.
      router.get('/resources/charts/:identifier', (req: Request, res: Response) => {
        const { identifier } = req.params as Record<string, string>;
        const provider = Object.hasOwn(chartProviders, identifier)
          ? chartProviders[identifier]
          : undefined;
        if (provider && servedOnV1(provider)) {
          res.json(sanitizeProvider(provider));
        } else {
          res.status(404).send('Not found');
        }
      });

      router.get('/resources/charts', (_req: Request, res: Response) => {
        const sanitized = Object.fromEntries(
          Object.entries(chartProviders)
            .filter(([, provider]) => servedOnV1(provider))
            .map(([k, provider]) => [k, sanitizeProvider(provider)])
        );
        res.json(sanitized);
      });

      return router;
    }
  };

  // Discover the signalk-container plugin's manager API, which runs the
  // container toolchain (S-57, BSB raster, Pilot, basemaps). The App Store's
  // `signalk.recommends` declaration in our package.json prompts users to
  // install it, but plugin load order is not deterministic, so this waits up
  // to 30 s. Without it, conversions run on the built-in GDAL (WebAssembly):
  // no error, just a log line.
  const discoverContainerRuntime = async (started: number): Promise<void> => {
    const listPlugins = app.getPluginsList?.bind(app);
    const containerManager = await waitForContainerManager({
      isInstalled: listPlugins
        ? async () => {
            const plugins = await listPlugins();
            return plugins.some((p) => p.id.includes('signalk-container') && p.enabled);
          }
        : undefined
    });
    // The wait can outlast this lifecycle; the next start looks again.
    if (lifecycle !== started) {
      return;
    }
    if (!containerManager) {
      console.log(
        `[charts-provider] signalk-container not available — converting charts with the ${describeBackend('wasm')}`
      );
      return;
    }
    const runtime = containerManager.getRuntime();
    app.debug(
      `signalk-container detected: ${runtime?.runtime ?? 'unknown'} ${runtime?.version ?? ''}`.trim()
    );

    // Reap any helper containers leaked by a previous Signal K crash
    // mid-conversion. Each reaped orphan clears the matching install record
    // and converting flag so the catalog UI doesn't show "Installed" or
    // "Converting…" for a job that no longer exists. Requires
    // signalk-container >= 1.3.0; older versions don't have the API and we
    // just skip. Only before this process started a job of its own: start()
    // runs again on every config save while the previous start's
    // conversions keep running, and their jobs are not orphans.
    if (
      typeof containerManager.cleanupOrphanedJobs !== 'function' ||
      orphanReapDone ||
      hasStartedJobs()
    ) {
      return;
    }
    orphanReapDone = true;
    try {
      // Synchronously after the hasStartedJobs check, so no job of ours can
      // start before the reap and be removed by it.
      const cleanup = await holdJobsDuring(
        containerManager.cleanupOrphanedJobs({
          ownerPluginId: PLUGIN_OWNER_ID
        })
      );
      // The rollback below clears process-wide conversion state, and reaping
      // runs once per process, so it goes on even if a config save restarted
      // the plugin meanwhile.
      // Labels we set on runJob calls have the form `<stage>-<chartNumber>`,
      // where <stage> is one of a fixed set of strings. A greedy
      // `replace(/^[a-z-]+-/, '')` would corrupt chartNumbers that themselves
      // contain hyphens, so match the known prefixes and take everything after.
      const STAGES = [
        'gdal-export',
        'gdal-translate',
        'gdal-rasterize',
        'tar-extract',
        'tile-join',
        'tippecanoe',
        'gdaladdo'
      ];
      const extractChartNumber = (label: string | undefined): string | null => {
        if (!label) {
          return null;
        }
        for (const stage of STAGES) {
          const prefix = `${stage}-`;
          if (label.startsWith(prefix)) {
            return label.slice(prefix.length) || null;
          }
        }
        return null;
      };

      for (const orphan of cleanup.reaped) {
        const chartNumber = extractChartNumber(orphan.label);
        app.debug(
          `Reaped orphan job ${orphan.name} (${orphan.label ?? 'no label'}); ` +
            `rolling back chart ${chartNumber ?? '<unknown>'}`
        );
        if (chartNumber) {
          setConvertingState(chartNumber, false);
          // A restart/crash can land here mid-update. rollbackInstall
          // restores the prior on-disk version (UPDATE) or drops the pending
          // record (FRESH); for a committed record it's a no-op, so a
          // spurious reap of an already-installed chart doesn't delete it.
          rollbackInstall(chartNumber);
        }
      }
      if (cleanup.reaped.length > 0) {
        console.log(
          `[charts-provider] Reaped ${cleanup.reaped.length} orphan job(s) ` +
            `from a previous Signal K lifecycle`
        );
      }
    } catch (err) {
      app.debug(`Orphan cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // The local WFS proxy for peer plugins (docs/wfs-proxy.md), published on
  // globalThis like the ENC store once it listens; a stop meanwhile closes it.
  const startLocalWfsProxy = async (started: number): Promise<void> => {
    let running: WfsProxyRunning;
    try {
      running = await startWfsProxy({
        dataDir: app.getDataDirPath(),
        maxAgeDays: wfsMaxAgeDays,
        maxBytes: wfsMaxBytes,
        sources: () => wfsSources().list(),
        sourcesKnown: () => wfsSources().readable(),
        // Not while the link's state is still being learnt: it may be metered.
        mayRefresh: () =>
          internet === null || (internet.mayRunBackground() && !internet.deciding()),
        log: (message) => {
          app.debug(message);
        },
        warn: (message) => {
          app.error(message);
        }
      });
    } catch (err) {
      app.error(`Local WFS proxy not started: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (started !== lifecycle || stopped) {
      releaseWfsProxy(running);
      return;
    }
    wfsProxy = running;
  };

  const doStartup = async (config: PluginConfig): Promise<void> => {
    stopped = false;
    const started = lifecycle;
    app.debug(`** loaded config: ${JSON.stringify(config)}`);
    props = { ...config };
    internet?.stop();
    const gate = new InternetGate({
      subscribeState: subscribeInternetState(app.subscriptionmanager, (error) => {
        app.debug(`signalk-internet state subscription: ${String(error)}`);
      }),
      getPluginsList: app.getPluginsList?.bind(app),
      allowMeteredCharts: () => props.allowMeteredChartDownloads === true
    });
    internet = gate;

    setCpuBudget(props.cpuBudget);
    setConversionEnginePreference(props.conversionEngine);

    getDefaultChartsPath(); // ensure lazy init
    const chartPath = props.chartPath || defaultChartsPath;

    // Is the effective path the host folder the installer bind-mounted (via
    // SIGNALK_CHARTS_HOST_PATH)? If so we must NOT create it on demand: that
    // folder is supposed to already exist (the installer made it and mounted
    // it), so a missing dir means a missing mount — and `mkdir`-ing it would
    // silently shadow the absent mount with an ephemeral in-container dir whose
    // charts vanish on container recreate. isHostMountPath normalizes both
    // sides so a trailing slash / `.`/`..` can't divert the mount into the
    // mkdir branch.
    const isHostMount = isHostMountPath(chartPath, process.env.SIGNALK_CHARTS_HOST_PATH);

    let exists: boolean;
    let createdOrWritable: boolean;
    if (isHostMount) {
      // Probe, never create.
      exists = fs.existsSync(chartPath);
      createdOrWritable = exists && isDirWritable(chartPath);
    } else {
      // In-data-volume default or a user-typed path: create-on-demand, then
      // verify it is an actually-writable directory. ensureDirectoryExists
      // returns true for any path that already exists, so without the
      // isDirWritable probe an existing read-only dir (or a regular file at
      // that path) would slip through as usable and only fail on first write.
      createdOrWritable = ensureDirectoryExists(chartPath) && isDirWritable(chartPath);
      exists = fs.existsSync(chartPath);
    }

    const access = classifyChartDirAccess(isHostMount, exists, createdOrWritable);
    if (!access.ok) {
      if (access.reason === 'mount-missing') {
        // NB: clearing the Chart path setting does NOT help here — with
        // SIGNALK_CHARTS_HOST_PATH still set, the default resolves right back to
        // this same (missing) mount. The real fixes are restoring the mount or
        // removing the installer env / pointing at a reachable in-container dir.
        app.setPluginError(
          `Shared charts folder is not mounted into the container at ${chartPath}. ` +
            `Charts live in a host folder the installer shares with the container; that ` +
            `mount appears to be missing. Re-run the installer to restore it, remove the ` +
            `installer-provided SIGNALK_CHARTS_HOST_PATH setting, or set Chart path to a ` +
            `directory that is reachable inside the container.`
        );
      } else if (access.reason === 'exists-unwritable') {
        app.setPluginError(
          `Chart directory exists but is not writable by Signal K: ${chartPath}. ` +
            `In a container this is usually a folder-ownership mismatch — make sure the ` +
            `host folder is owned by the user that runs Signal K.`
        );
      } else {
        app.setPluginError(`Chart directory is not writable: ${chartPath}`);
      }
      app.setPluginStatus('Started (no chart directory)');
      return;
    }

    // Drop a marker file at the resolved chart path. Lets users (especially
    // running under Docker/Podman) confirm the bind mount points where they
    // expect by looking for this file on the host filesystem.
    const marker = writeChartPathMarker(chartPath, pluginVersion, {
      onError: (msg) => app.debug(msg)
    });
    if (marker) {
      console.log(`[charts-provider] chartPath resolved to ${chartPath} (marker: ${marker})`);
    } else {
      console.log(`[charts-provider] chartPath resolved to ${chartPath} (marker write failed)`);
    }

    initChartState(pluginDataDir);
    initFolderState(pluginDataDir);

    const dataDir = pluginDataDir;
    // A catalog update can change what an online chart points at, or make
    // one resolvable for the first time; re-serve them all.
    setCatalogChangedListener(() => {
      reannounceOnlineCharts();
    });
    initCatalogManager(dataDir, app.debug.bind(app));
    initEncIndexManager(dataDir, app.debug.bind(app));
    initCustomCatalogManager(dataDir, app.debug.bind(app));
    initChartSetCache(dataDir, app.debug.bind(app));
    // A start never has a chart set in flight in this lifecycle's state,
    // but a config save restarts the plugin while module-level runs survive,
    // so only sweep when nothing is building.
    // Sets are named by their files, parsed or not; a folder that cannot be
    // read names none, and then no cache is taken for a deleted set's.
    const savedSetIds = savedCatalogIds();
    if (savedSetIds !== null && savedSetIds.every((setId) => !isCatalogBusy(setId))) {
      sweepChartSetCache(new Set(savedSetIds));
    }
    initEncStore(dataDir, app.debug.bind(app));
    for (const name of sweepEncStore()) {
      app.debug(`Removed leftover ENC store work folder: ${name}`);
    }
    if (savedSetIds !== null) {
      void shareChartSets(savedSetIds);
    }
    const odc = new OpenDataCharts({
      dataDir,
      indexUrl: process.env.OPEN_DATA_INDEX_URL || DEFAULT_OPEN_DATA_INDEX_URL,
      chartPath: () => props.chartPath || defaultChartsPath,
      debug: app.debug.bind(app),
      error: app.error.bind(app),
      mayRunBackground: () => gate.mayRunBackground() && !gate.deciding(),
      chartsChanged: (change) => openDataChartsChanged(change)
    });
    openData = odc;
    odc.sweep();
    if (openDataCheckInterval) {
      clearInterval(openDataCheckInterval);
    }
    openDataCheckInterval = setInterval(
      () => {
        odc.refreshIndexInBackground();
      },
      24 * 60 * 60 * 1000
    );
    openDataCheckInterval.unref();
    // The startup round waits for signalk-internet's first state, when that
    // plugin is enabled, so a restart on a metered link downloads nothing.
    void gate.firstStateKnown().then(() => {
      gate.runWhenBackgroundAllowed(() => {
        odc.refreshIndexInBackground();
        void refreshCatalog();
        // Saved chart sets need a current index for their update status; a
        // device without any waits until the ENC Charts tab is opened.
        if (listCustomCatalogs().length > 0) {
          void refreshEncIndex();
        }
      });
    });
    // Synthesized and masked raster tiles; kept in the data dir, never the chart folder.
    void overzoomTileCache.init(path.join(dataDir, 'raster-tile-cache'));
    void maskedTileCache.init(path.join(dataDir, 'masked-tile-cache'), {
      maxBytes: (props.maskedCacheLimitMB ?? DEFAULT_MASKED_CACHE_LIMIT_MB) * 1024 * 1024
    });
    onlineTileStore?.close();
    onlineTileStore = new OnlineTileStore(path.join(dataDir, 'online-tile-cache'));
    // Applies a limit lowered since the last start without waiting for a tile.
    onlineTileStore.setLimit(
      (props.onlineCacheLimitMB ?? DEFAULT_ONLINE_CACHE_LIMIT_MB) * 1024 * 1024
    );
    onlineTileProxy = new OnlineTileProxy(
      onlineTileStore,
      httpTileFetcher(
        `signalk-charts-provider-simple/${pluginVersion} (+https://github.com/dirkwa/signalk-charts-provider-simple)`
      ),
      Date.now,
      () => gate.mayFetchCharts(),
      (props.onlineTileRefreshDays ?? DEFAULT_TILE_REFRESH_DAYS) * 24 * 60 * 60 * 1000
    );
    areaDownloader?.cancelAll();
    areaDownloader = new AreaDownloader(onlineTileProxy, undefined, {
      store: onlineTileStore,
      freeBytes: () => freeDiskBytes(dataDir),
      sizeBytes: () => diskSizeBytes(dataDir)
    });
    void areaExporter?.stop();
    areaExporter = new AreaExporter(
      onlineTileStore,
      path.join(dataDir, 'online-tile-exports'),
      () => freeDiskBytes(dataDir),
      () => diskSizeBytes(dataDir)
    );
    maskedTiles = new MaskedTiles(onlineTileProxy, maskedTileCache, getLandIndex);
    // Masked chart versions appear once the land index is built, and go if it is deleted.
    const landIndexOptions: Parameters<typeof initLandIndex>[1] = {
      userAgent: `signalk-charts-provider-simple/${pluginVersion}`,
      onChange: () => {
        reannounceOnlineCharts();
      },
      // A build cut short resumes only while a masked version waits for it.
      needed: async () => (await findOnlineChartFiles(chartPath)).some((f) => f.mask),
      // On a metered or offline link the build resumes once the link allows it.
      mayResume: async () => {
        await gate.firstStateKnown();
        if (gate.mayRunBackground()) {
          return true;
        }
        gate.runWhenBackgroundAllowed(() => {
          initLandIndex(dataDir, landIndexOptions);
        });
        return false;
      }
    };
    initLandIndex(dataDir, landIndexOptions);

    try {
      for (const name of sweepLeftoverTempDirs(dataDir)) {
        console.log(`[charts-provider] Removed leftover temp directory: ${name}`);
      }
    } catch (e) {
      app.debug(
        `Error scanning for temp directories: ${e instanceof Error ? e.message : String(e)}`
      );
    }

    initS57Converter(app.debug.bind(app));
    initRncConverter(app.debug.bind(app));

    // Bring up the display path (chart loading + resource-provider
    // registration) first, so Freeboard-SK's GET
    // /signalk/v2/api/resources/charts answers as soon as possible.
    app.debug(`Start chart provider. Chart path: ${chartPath}`);
    // Plugins that write S-100 sets (forecasts) replace their datasets on their own schedule.
    // Watched from before the first scan, so a catalog written during it is read again after.
    let catalogsLoaded = false;
    let catalogChangedEarly = false;
    stopCatalogWatch?.();
    stopCatalogWatch = watchExchangeCatalogs(
      chartPath,
      () => {
        if (catalogsLoaded) {
          reannounceExchangeSets();
        } else {
          catalogChangedEarly = true;
        }
      },
      (message) => {
        app.error(message);
      }
    );
    onlineTimeActive = true;
    const loadOk = await loadChartProviders(chartPath);
    if (lifecycle !== started) {
      return;
    }

    if (serverMajorVersion === 2) {
      app.debug('** Registering v2 API paths **');
      registerAsProvider();
    }

    // Report Started for the display path. Don't clobber a load error
    // (loadChartProviders sets one).
    if (loadOk) {
      app.setPluginStatus('Started');
    }

    stopMultihelm();
    if (props.multihelmLocalCopy === true) {
      startMultihelm(chartPath);
    }
    if (props.multihelmFromMaster !== false) {
      startMasterCharts();
    }
    stopTidalCurrents();
    const tidalCurrentsDir = path.join(chartPath, TIDAL_CURRENTS_FOLDER);
    if (props.tidalCurrents !== false) {
      startTidalCurrents(tidalCurrentsDir);
    } else {
      removeFeedFolder(tidalCurrentsDir);
    }

    announcedSets = exchangeSetStates();
    catalogsLoaded = true;
    if (catalogChangedEarly) {
      reannounceExchangeSets();
    }

    // Publish the in-process refresh hook for peer plugins (same pattern
    // as other plugins' globalThis hand-offs): chart
    // PRODUCERS that drop .mbtiles into the charts directory while the
    // server runs (e.g. signalk-corridor-tile-downloader) need a rescan
    // to get their files registered: only S-100 catalogs are watched.
    // The global is an in-process hand-off: no HTTP round-trip, so it
    // also works on servers with security enabled. Published as soon as
    // the display path is live and
    // withdrawn in stop().
    (globalThis as unknown as ChartsProviderRefreshGlobal).__signalk_chartsProviderRefresh =
      async (): Promise<number> => {
        // Reject (rather than resolve with the stale count) when the rescan
        // failed, so peer plugins can tell a failed refresh from a successful
        // one.
        if (!(await refreshChartProviders())) {
          throw new Error('Chart providers refresh failed');
        }
        return Object.keys(chartProviders).length;
      };

    // The shared ENC store for peer plugins, such as signalk-underkeel,
    // which read its cells in place: the same in-process hand-off.
    (globalThis as unknown as ChartsProviderEncGlobal).__signalk_chartsProviderEnc = {
      apiVersion: ENC_STORE_API_VERSION,
      root: encStoreRoot(),
      collections: listCollections,
      collection: getCollection,
      onChange: onEncStoreChange,
      state: encCollectionState,
      cellsIn: storedCellsIn,
      requestArea: (bbox, requester) => requestArea(bbox, requester)
    };

    // Offers to peer plugins: chart tiles, for signalk-collision-alerts, which
    // reads the land on S-57 charts, and the local WFS proxy, for
    // signalk-underkeel. A PropertyValue is kept for good and capped
    // server-wide, while Signal K restarts the plugin on every config save, so
    // each is offered once per server process, and not again after a failed
    // emit; each reads what the plugin serves at the time of the call. Test
    // harnesses and very old servers have no PropertyValues.
    const offerOnce = (name: string, what: string, value: unknown): void => {
      if (
        offered.has(name) ||
        typeof (app as Partial<ExtendedServerAPI>).emitPropertyValue !== 'function'
      ) {
        return;
      }
      offered.add(name);
      try {
        app.emitPropertyValue(name, value);
      } catch (err) {
        app.error(`Could not offer ${what} to other plugins: ${String(err)}`);
      }
    };
    offerOnce(
      CHART_TILES_PROPERTY,
      'chart tiles',
      chartTilesOf(() => chartProviders)
    );
    offerOnce(
      WFS_PROPERTY,
      'the local WFS proxy',
      wfsOffer(() => wfsProxy)
    );
    offerOnce(
      S100_PROPERTY,
      'the S-100 charts',
      s100ChartsOf(() => chartProviders, s100Changes)
    );

    if (props.wfsProxy !== false) {
      void startLocalWfsProxy(started);
    }

    // Wipe any quarantine subdirs left behind by a previous server
    // lifecycle. Conversions write into <dataDir>/in-progress/<chartNumber>/
    // and only promote to chartPath on success — if Signal K crashed
    // mid-conversion the partial .mbtiles is in the quarantine and
    // safe to drop.
    try {
      const swept = sweepStaleQuarantineDirs(app.getDataDirPath());
      if (swept > 0) {
        console.log(
          `[charts-provider] Swept ${swept} stale conversion quarantine dir(s) from a previous lifecycle`
        );
      }
    } catch (err) {
      app.debug(`Quarantine sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // A stopped plugin starts no timers, listeners or housekeeping.
    if (lifecycle !== started) {
      return;
    }

    // Look for signalk-container in the background: only a conversion set to
    // the container toolchain needs it, and one requested meanwhile waits for
    // the discovery.
    void discoverContainerRuntime(started);

    startCatalogUpdateChecker();

    if (globalJobCompletedListener) {
      downloadManager.removeListener('job-completed', globalJobCompletedListener);
    }
    globalJobCompletedListener = (job: DownloadJob): void => {
      app.debug(
        `Download job completed: ${job.id}, extracted files: ${job.extractedFiles.join(', ')}`
      );

      // A job staged in quarantine is enabled by its own listener once its
      // files are promoted; keying it here would store a quarantine path.
      if (
        !isWithinBase(job.targetDir, chartPath) ||
        isWithinBase(job.targetDir, path.join(app.getDataDirPath(), 'in-progress'))
      ) {
        return;
      }
      for (const fileName of job.extractedFiles) {
        const relativePath = path.relative(chartPath, path.join(job.targetDir, fileName));
        setChartEnabled(relativePath, true);
        app.debug(`Enabled downloaded chart: ${relativePath}`);
      }

      void refreshChartProviders().then(() => {
        for (const fileName of job.extractedFiles) {
          const chartId = chartIdFromFilename(fileName);

          if (chartProviders[chartId]) {
            const chartData = sanitizeProvider(chartProviders[chartId], 2);
            emitChartDelta(chartId, chartData);
            app.debug(`Delta emitted for downloaded chart: ${chartId}`);
          }
        }
      });
    };
    downloadManager.on('job-completed', globalJobCompletedListener);

    // Filesystem housekeeping (removing invalid .mbtiles and orphaned
    // journal/WAL files) runs independently of the display path so it can
    // never delay chart listing. It rescans the chart directory itself
    // rather than reusing the startup snapshot — charts may have been
    // uploaded/downloaded/converted since, and a stale snapshot would
    // delete them as "invalid". It waits a while first: housekeeping is
    // never urgent, and a lifecycle that ends sooner (Signal K restarts
    // the plugin on each config save) then never opens the chart files a
    // second time, which on Windows would keep them locked past stop().
    if (started === lifecycle) {
      sweepTimer = setTimeout(() => {
        sweepTimer = null;
        void cleanupChartDirectory(chartPath);
      }, SWEEP_DELAY_MS);
      sweepTimer.unref();
    }
  };

  // A chart is served only when its own flag AND every ancestor folder's
  // flag are enabled; folder state is a separate layer that never rewrites
  // per-chart state.
  const isChartVisible = (chartPath: string, filePath: string): boolean => {
    const relativePath = path.relative(chartPath, filePath);
    return isChartEnabled(relativePath) && isFolderPathEnabled(path.dirname(relativePath));
  };

  // findCharts opens a file handle for every chart it finds; any provider
  // that doesn't make it into (or drops out of) `chartProviders` must be
  // closed explicitly or the handle leaks — and on Windows keeps the
  // chart file locked. Safe to call on live objects being replaced:
  // MBTiles serving is synchronous from map lookup to handle use, so no
  // in-flight request can hold a closed handle across an await. A PMTiles
  // read in flight on a closed archive fails and answers 500 once.
  const closeProviderHandles = (providers: Iterable<ChartProvider>): void => {
    for (const provider of providers) {
      closeChartHandle(provider);
    }
  };

  // Drop cached synthesized tiles of charts that were deleted or replaced,
  // and masked tiles of versions that are gone or were made from an older
  // land index. Takes the full scan, so a disabled chart keeps its tiles.
  const pruneRasterTileCacheFor = (charts: Record<string, ChartProvider>): void => {
    const overzoomKeys = Object.values(charts)
      .filter((c) => c._fileFormat === 'mbtiles' && c._filePath)
      .map((c) => overzoomTileCache.fileKey(c._filePath))
      .filter((key): key is string => key !== null);
    void overzoomTileCache.prune(overzoomKeys);
    const landVersion = getLandIndex()?.version;
    const maskedKeys = Object.values(charts)
      .filter((c) => c._mask && c._catalogId && landVersion)
      .map((c) =>
        maskedTileCache.key(
          maskedCacheText(c._catalogId ?? '', c._mask ?? 'water-only', landVersion ?? '')
        )
      )
      .filter((key): key is string => key !== null);
    void maskedTileCache.prune(maskedKeys);
  };

  // A catalog update can change what an online chart points at, or make one
  // resolvable for the first time, and the land index coming or going adds
  // or removes masked versions; re-serve them all.
  const reannounceOnlineCharts = (): void => {
    const onlineBefore = Object.keys(chartProviders).filter(
      (id) => chartProviders[id]?._fileFormat === 'online'
    );
    void refreshChartProviders().then(() => {
      for (const [id, provider] of Object.entries(chartProviders)) {
        if (provider._fileFormat === 'online') {
          emitChartDelta(id, sanitizeProvider(provider, 2));
        }
      }
      // Charts no longer served (their entry left the catalog, or a masked
      // version lost its land index); retract them so plotters drop them too.
      for (const id of onlineBefore) {
        if (!chartProviders[id]) {
          emitChartDelta(id, null);
        }
      }
    });
  };

  // An exchange set's catalog changed on disk: serve its datasets as they are now, and tell
  // plotters about every S-100 chart that came, changed or went.
  const reannounceExchangeSets = (): void => {
    void refreshChartProviders().then((ok) => {
      if (!ok) {
        return;
      }
      const now = exchangeSetStates();
      for (const [id, state] of now) {
        if (announcedSets.get(id) !== state) {
          emitChartDelta(id, sanitizeProvider(chartProviders[id], 2));
        }
      }
      for (const id of [...announcedSets.keys()]) {
        if (!now.has(id)) {
          emitChartDelta(id, null);
        }
      }
    });
  };

  // An S-100 chart as served, with the list its URL answers: a dataset replaced by another
  // file, or moved within the set's extent, changes nothing else, and a plotter holding the
  // old list must still hear of it.
  const exchangeSetState = (provider: ChartProvider): string | undefined => {
    const listed = provider._datasets?.datasets ?? provider._s101?.cells;
    if (!listed) {
      return undefined;
    }
    return JSON.stringify([sanitizeProvider(provider, 2), listed]);
  };

  const exchangeSetStates = (): Map<string, string> => {
    const states = new Map<string, string>();
    for (const [id, provider] of Object.entries(chartProviders)) {
      const state = exchangeSetState(provider);
      if (state) {
        states.set(id, state);
      }
    }
    return states;
  };

  // Every delta about a chart is what plotters now hold of it.
  const recordAnnounced = (chartId: string): void => {
    const provider = Object.hasOwn(chartProviders, chartId) ? chartProviders[chartId] : undefined;
    const state = provider && exchangeSetState(provider);
    if (state) {
      announcedSets.set(chartId, state);
    } else {
      announcedSets.delete(chartId);
    }
  };

  const partitionVisibleCharts = (
    chartPath: string,
    charts: Record<string, ChartProvider>
  ): Record<string, ChartProvider> => {
    const visible: Record<string, ChartProvider> = {};
    const dropped: ChartProvider[] = [];
    for (const [identifier, chart] of Object.entries(charts)) {
      if (isChartVisible(chartPath, chart._filePath || '')) {
        visible[identifier] = chart;
      } else {
        dropped.push(chart);
      }
    }
    closeProviderHandles(dropped);
    return visible;
  };

  // Load enabled charts into `chartProviders` and prune stale install
  // records. Display-critical: must run (and resolve) before the resource
  // provider is registered so `listResources` has charts to return. Returns
  // true on success, false if the chart directory could not be read.
  const loadChartProviders = async (chartPath: string): Promise<boolean> => {
    const started = lifecycle;
    const scanNumber = ++refreshesStarted;
    try {
      const charts = await findCharts(chartPath, resolveOnlineChart, getLandIndex() !== null);
      if (lifecycle !== started) {
        closeProviderHandles(Object.values(charts));
        return false;
      }
      if (scanNumber < refreshInstalled) {
        closeProviderHandles(Object.values(charts));
        return true;
      }
      refreshInstalled = scanNumber;
      pruneRasterTileCacheFor(charts);
      const enabledCharts = partitionVisibleCharts(chartPath, charts);

      app.debug(
        `Chart provider: Found ${Object.keys(charts).length} charts (${Object.keys(enabledCharts).length} enabled) from ${chartPath}.`
      );
      const previous = chartProviders;
      chartProviders = enabledCharts;
      announceReplacedFiles(previous);
      closeProviderHandles(Object.values(previous));
      syncOnlineTime();
      syncCatalogues();
      s100Changes.notify();

      pruneStaleInstalls(Object.keys(charts), chartPath);
      return true;
    } catch (e: unknown) {
      console.error(`Error loading chart providers`, e instanceof Error ? e.message : String(e));
      if (lifecycle !== started) {
        return false;
      }
      chartProviders = {};
      s100Changes.notify();
      app.setPluginError(`Error loading chart providers`);
      return false;
    }
  };

  const cleanupChartDirectory = async (chartPath: string): Promise<void> => {
    // findCharts opens a sqlite handle per chart. This rescan's handles are
    // never stored in chartProviders, so stop() cannot reach them. On Windows
    // an open handle locks the .mbtiles, failing the unlinks below and any
    // delete of the directory, so they are closed as soon as the paths are
    // read, and in the finally below on every path.
    const started = lifecycle;
    let scanned: ChartProvider[] = [];
    try {
      // Listed before the charts are validated: a chart promoted into the
      // folder after this listing is never a candidate, so the sweep cannot
      // delete a chart that a finishing upload or conversion just placed.
      const allFiles = await scanChartsRecursively(chartPath);
      // Each chart file's identity as listed, to tell it apart from a file
      // renamed over it later (a conversion promoting a chart of the same
      // name). bigint: an inode can pass 2^53 (NTFS, ReFS).
      const listed = new Map<string, fs.BigIntStats>();
      for (const file of allFiles) {
        if (file.name.endsWith('.mbtiles')) {
          try {
            listed.set(file.path, fs.statSync(file.path, { bigint: true }));
          } catch {
            // Gone already: nothing to remove.
          }
        }
      }
      // A chart that lost its identifier to another is valid, only not served.
      const validPaths = new Set<string>();
      const charts = await findCharts(
        chartPath,
        resolveOnlineChart,
        getLandIndex() !== null,
        validPaths
      );
      scanned = Object.values(charts);
      closeProviderHandles(scanned);
      scanned = [];
      // A stopped plugin no longer owns the chart folder.
      if (lifecycle !== started) {
        return;
      }
      // Repairable charts (valid tiles, missing metadata.bounds) are
      // deliberately excluded from findCharts(), so they'd otherwise be
      // unlinked here as "invalid" — destroying the very files the repair
      // flow exists to fix. Treat them as valid so the sweep skips them.
      const repairable = await findRepairableCharts(chartPath);
      for (const rc of repairable) {
        validPaths.add(rc.filePath);
      }
      if (lifecycle !== started) {
        return;
      }
      for (const file of allFiles) {
        if (file.name.endsWith('.mbtiles') && !validPaths.has(file.path)) {
          // Only the file found invalid goes: one replaced since the listing
          // (another device or inode) or rewritten in place (another size or
          // time) came after the charts were validated, and is kept.
          const before = listed.get(file.path);
          let current: fs.BigIntStats;
          try {
            current = fs.statSync(file.path, { bigint: true });
          } catch {
            continue;
          }
          if (
            !before ||
            current.dev !== before.dev ||
            current.ino !== before.ino ||
            current.size !== before.size ||
            current.mtimeNs !== before.mtimeNs
          ) {
            continue;
          }
          console.log(`[charts-provider] Removing invalid .mbtiles file: ${file.name}`);
          try {
            fs.unlinkSync(file.path);
          } catch (e) {
            app.debug(
              `Failed to remove ${file.path}: ${e instanceof Error ? e.message : String(e)}`
            );
          }
        }
      }

      const cleanOrphans = (dir: string): void => {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!entry.name.startsWith('.') && entry.name !== 'node_modules') {
              cleanOrphans(fullPath);
            }
          } else if (
            entry.name.endsWith('.mbtiles-journal') ||
            entry.name.endsWith('.mbtiles-wal') ||
            entry.name.endsWith('.partial_tiles.db')
          ) {
            console.log(`[charts-provider] Removing orphaned file: ${entry.name}`);
            try {
              fs.unlinkSync(fullPath);
            } catch (e) {
              app.debug(
                `Failed to remove orphan ${fullPath}: ${e instanceof Error ? e.message : String(e)}`
              );
            }
          }
        }
      };
      cleanOrphans(chartPath);
    } catch (e) {
      app.debug(`Error cleaning chart directory: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      // Also on the error path: a scan that failed partway still opened
      // handles for the charts it did reach.
      closeProviderHandles(scanned);
    }
  };

  const finalizeUploadedFiles = async (
    uploadedFiles: string[],
    targetFolder: string,
    basePath: string
  ): Promise<void> => {
    for (const filename of uploadedFiles) {
      const uploadDir =
        targetFolder && targetFolder !== '/' ? path.join(basePath, targetFolder) : basePath;
      const relativePath = path.relative(basePath, path.join(uploadDir, filename));
      setChartEnabled(relativePath, true);
      app.debug(`Enabled uploaded chart: ${relativePath}`);
    }

    await refreshChartProviders();

    for (const filename of uploadedFiles) {
      const chartId = chartIdFromFilename(filename);

      if (chartProviders[chartId]) {
        const chartData = sanitizeProvider(chartProviders[chartId], 2);
        emitChartDelta(chartId, chartData);
      }
    }
  };

  /**
   * Extract the S-100 exchange sets of a staged ZIP, check them and move each
   * into a folder of its own in the target folder, answering the request.
   */
  const importS100Sets = async (
    stagedZipPath: string,
    sets: string[],
    extractDir: string,
    archiveName: string,
    promoteTarget: string,
    basePath: string,
    res: Response
  ): Promise<void> => {
    const extracted = await extractS100Sets(stagedZipPath, sets, archiveName, extractDir);
    const isSet = (provider: ChartProvider): boolean =>
      provider._s101 !== undefined || provider._datasets !== undefined;
    const before = new Map(
      Object.entries(chartProviders)
        .filter(([, provider]) => isSet(provider))
        .map(([chartId, provider]) => [chartId, path.resolve(provider._filePath)])
    );
    const saved = await promotions(async () => {
      const taken = await collectChartIds(basePath);
      const setDirs = await exchangeSetDirs(basePath);
      const names: string[] = [];
      const promoted: PromotedSet[] = [];
      try {
        for (const set of extracted.sets) {
          const name = await setNameIn(promoteTarget, set.name, taken, setDirs);
          promoted.push(await promoteSet(set.dir, promoteTarget, name));
          taken.add(name);
          names.push(name);
        }
      } catch (err) {
        // All the archive's sets or none: put back what this upload replaced.
        for (const done of promoted.reverse()) {
          await done.rollback();
        }
        throw err;
      }
      for (const done of promoted) {
        await done.commit();
      }
      return names;
    });

    for (const name of saved) {
      setChartEnabled(path.relative(basePath, path.join(promoteTarget, name)), true);
    }
    await refreshChartProviders();
    const dirs = new Set(saved.map((name) => path.resolve(promoteTarget, name)));
    // Also a set elsewhere whose chart id moved: a new set can take the id its product had.
    for (const [chartId, provider] of Object.entries(chartProviders)) {
      const dir = path.resolve(provider._filePath);
      if (dirs.has(dir) || (isSet(provider) && before.get(chartId) !== dir)) {
        emitChartDelta(chartId, sanitizeProvider(provider, 2));
      }
    }
    // A product the replaced set had and the new one has not.
    for (const [chartId] of before) {
      if (!Object.hasOwn(chartProviders, chartId)) {
        emitChartDelta(chartId, null);
      }
    }

    app.debug(
      `Imported S-100 set(s) ${saved.join(', ')} from ${archiveName} into ${promoteTarget}`
    );
    res.status(200).json({
      success: true,
      message: `${saved.length === 1 ? 'S-100 exchange set' : `${String(saved.length)} S-100 exchange sets`} imported from ${archiveName}`,
      files: saved,
      exchangeSets: saved,
      skipped: extracted.skipped
    });
  };

  /**
   * Extract a staged ZIP and promote the charts it contains, answering the
   * request on every outcome. Shared by the single-request and chunked ZIP
   * routes so their error mapping can't drift apart.
   *
   * An archive holding an S-100 exchange set (a CATALOG.XML) is imported as
   * that set. An archive with no `.mbtiles` but S-57 cells or BSB charts is left
   * unanswered and its kind returned, for the caller to convert; otherwise
   * the request has been answered and the result is null.
   */
  const extractAndPromoteZip = async (
    stagedZipPath: string,
    quarantineDir: string,
    archiveName: string,
    targetFolder: string,
    promoteTarget: string,
    basePath: string,
    res: Response
  ): Promise<'s57' | 'rnc' | null> => {
    const extractDir = path.join(quarantineDir, 'extracted');
    let extracted;
    let s100: S100ArchiveContents;
    try {
      s100 = await s100ArchiveContents(stagedZipPath);
      if (s100.sets.length > 0) {
        await importS100Sets(
          stagedZipPath,
          s100.sets,
          path.join(quarantineDir, 'extracted-s100'),
          archiveName,
          promoteTarget,
          basePath,
          res
        );
        return null;
      }
      extracted = await extractMbtilesFromZip(stagedZipPath, extractDir);
    } catch (err) {
      if (err instanceof ZipLimitError) {
        res.status(413).json({ success: false, error: err.message });
        return null;
      }
      if (err instanceof S100ImportError) {
        res.status(400).json({ success: false, error: err.message });
        return null;
      }
      // Running out of disk is an expected failure at these sizes — a
      // multi-GB archive is staged *and* extracted, so it needs roughly
      // twice its own size free. Reporting that as "is it a valid ZIP
      // file?" sends the user off checking a file that was never at fault.
      if ((err as NodeJS.ErrnoException).code === 'ENOSPC') {
        res.status(507).json({
          success: false,
          error:
            'Not enough free disk space to extract this archive. Extraction needs about twice the archive size free while it runs.'
        });
        return null;
      }
      app.error(
        `Error extracting ZIP ${archiveName}: ` + (err instanceof Error ? err.message : String(err))
      );
      res.status(400).json({
        success: false,
        error: 'Could not read the ZIP archive. Is it a valid ZIP file?'
      });
      return null;
    }

    if (extracted.files.length === 0) {
      if (s100.datasetsWithoutCatalog) {
        res.status(400).json({
          success: false,
          error:
            'The ZIP archive holds S-100 datasets but no CATALOG.XML. Zip the whole exchange set, with the CATALOG.XML at its top or in its S100_ROOT folder.'
        });
        return null;
      }
      const kind = await convertibleArchiveKind(stagedZipPath);
      if (kind) {
        return kind;
      }
      res.status(400).json({
        success: false,
        error: 'No charts found in the ZIP archive: no .mbtiles, S-57 (.000) or BSB (.kap) files'
      });
      return null;
    }

    const saved = await promoteCharts(extractDir, extracted.files, promoteTarget);
    await finalizeUploadedFiles(saved, targetFolder, basePath);

    app.debug(`Extracted ${saved.length} chart(s) from ${archiveName} into ${promoteTarget}`);

    res.status(200).json({
      success: true,
      message: `${saved.length} chart${saved.length !== 1 ? 's' : ''} extracted from ${archiveName}`,
      files: saved,
      skipped: extracted.skipped
    });
    return null;
  };

  // Vector tiles past z22 resolve below a centimetre; nothing useful comes
  // out and the job runs much longer. Bound the inputs to that envelope so a typo
  // (`minzoom: 100`) is rejected at the boundary instead of silently
  // turning into a multi-hour conversion that produces unusable output.
  const ZoomLevel = Type.Integer({ minimum: 0, maximum: 22 });

  const CatalogDownloadBody = Type.Object({
    // `^https?://` is the floor: rejecting `file://`, `gopher://`, and the
    // bare-string SSRF case (e.g. supplying `169.254.169.254/...` as a
    // path-relative URL). Per-host allowlisting is a bigger conversation
    // — catalog charts come from many community-run hosts.
    url: Type.String({ minLength: 1, pattern: '^https?://' }),
    chartNumber: Type.String({ minLength: 1 }),
    catalogFile: Type.String({ minLength: 1 }),
    zipfileDatetime: Type.Optional(Type.String()),
    targetFolder: Type.Optional(Type.String()),
    minzoom: Type.Optional(ZoomLevel),
    maxzoom: Type.Optional(ZoomLevel)
  });

  const FolderCreateBody = Type.Object({
    folderPath: Type.String({ minLength: 1 })
  });

  const ChartToggleBody = Type.Object({
    enabled: Type.Boolean()
  });

  // folderPath travels in the body (not a URL param): nested folders contain
  // '/' and Express 5 rejects encoded %2F in path segments.
  const FolderToggleBody = Type.Object({
    folderPath: Type.String({ minLength: 1 }),
    enabled: Type.Boolean()
  });

  const MoveChartBody = Type.Object({
    chartPath: Type.String({ minLength: 1 }),
    targetFolder: Type.String({ minLength: 1 })
  });

  // The schema enforces the .mbtiles suffix; the post-parse guard then
  // rejects path-injection sequences (`..`, `/`, `\`) inside the stem.
  // TypeBox regex can't express that as cleanly as a plain check, and
  // mixing two patterns in one regex is the kind of subtle thing that
  // gets misread later.
  const RenameChartBody = Type.Object({
    chartPath: Type.String({ minLength: 1 }),
    newName: Type.String({ minLength: 1, pattern: '\\.mbtiles$' })
  });

  const AddOnlineChartBody = Type.Object({
    catalogId: Type.String({ minLength: 1 }),
    folder: Type.String({ minLength: 1 })
  });

  const MaskedVersionBody = Type.Object({
    chartPath: Type.String({ minLength: 1 }),
    mask: ChartMaskSchema,
    enabled: Type.Boolean(),
    // The user read and accepted the "Land only" warning.
    acknowledged: Type.Optional(Type.Boolean())
  });

  const AddCustomOnlineChartBody = Type.Object({
    name: Type.String({ minLength: 1, maxLength: 100 }),
    folder: Type.String({ minLength: 1 }),
    chart: CustomOnlineChartSchema
  });

  const AreaBboxSchema = Type.Tuple([
    Type.Number({ minimum: -180, maximum: 180 }),
    Type.Number({ minimum: -90, maximum: 90 }),
    Type.Number({ minimum: -180, maximum: 180 }),
    Type.Number({ minimum: -90, maximum: 90 })
  ]);
  const AreaZooms = {
    minzoom: Type.Integer({ minimum: 0, maximum: 24 }),
    maxzoom: Type.Integer({ minimum: 0, maximum: 24 })
  };
  const AreaExportBody = Type.Object({ bbox: AreaBboxSchema, ...AreaZooms });

  // Either a box or a drawn area. Across the antimeridian the longitudes of
  // `polygon` run on past 180 (or -180), so its edges say which way they go.
  const AreaDownloadBody = Type.Object({
    bbox: Type.Optional(AreaBboxSchema),
    polygon: Type.Optional(
      Type.Array(
        Type.Tuple([
          Type.Number({ minimum: -540, maximum: 540 }),
          Type.Number({ minimum: -90, maximum: 90 })
        ]),
        // One more than the corners allowed: a ring may repeat its first point.
        { maxItems: MAX_RING_POINTS + 1 }
      )
    ),
    ...AreaZooms
  });

  const ChartMetadataBody = Type.Object({
    name: Type.String({ minLength: 1 }),
    // Online charts only; null goes back to the catalog entry's opacity.
    defaultOpacity: Type.Optional(
      Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()])
    )
  });

  const RepairChartBody = Type.Object({
    // Case-insensitive: discovery matches `.mbtiles` case-insensitively, so
    // a hand-copied FOO.MBTILES can appear in the repair list and must pass
    // here too.
    chartPath: Type.String({ minLength: 1, pattern: '\\.[mM][bB][tT][iI][lL][eE][sS]$' })
  });

  // Multipart/header field schemas. Same domain rules as the JSON-body
  // counterparts: zoom bounds, https?:// URL floor, non-empty chart
  // names. parseShape (via Value.Convert) handles the busboy-string-only
  // wire format so `'9'` validates as the integer 9.
  const DownloadChartLockerFields = Type.Object({
    url: Type.String({ minLength: 1, pattern: '^https?://' }),
    targetFolder: Type.String({ minLength: 1 }),
    chartName: Type.String({ minLength: 1 })
  });

  const UploadFields = Type.Object({
    targetFolder: Type.Optional(Type.String())
  });

  const UploadZipFields = Type.Object({
    targetFolder: Type.Optional(Type.String())
  });

  // Ceiling on a single uploaded chart ZIP. Deliberately high: a single
  // regional MBTiles set routinely runs to 6 GB or more, and the ZIP is
  // staged whole before extraction, so the limit has to clear real-world
  // chart bundles with room to spare. Still bounded, so a runaway upload
  // can't silently fill the data volume. The extractor applies its own
  // uncompressed-size budget on top of this.
  //
  // Sizes above 4 GB require the archive to use ZIP64; `unzipper` reads
  // ZIP64 central directories, and the 64-bit sizes stay well inside
  // JavaScript's safe-integer range, so the arithmetic here is exact.
  const MAX_ZIP_UPLOAD_BYTES = 32 * 1024 * 1024 * 1024;

  // `x-upload-id` names a quarantine subdirectory, so it's restricted to a
  // conservative charset here rather than relying on downstream sanitizing:
  // no separators, no dots, nothing that could walk out of the quarantine
  // root even before `makeQuarantineDir` sanitizes it.
  const UploadZipChunkHeaders = Type.Object({
    'x-upload-id': Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' }),
    'x-upload-filename': Type.String({ minLength: 1, pattern: '\\.[zZ][iI][pP]$' }),
    'x-chunk-index': Type.Integer({ minimum: 0 }),
    'x-total-chunks': Type.Integer({ minimum: 1 }),
    'x-target-folder': Type.Optional(Type.String())
  });

  const UploadChunkHeaders = Type.Object({
    'x-upload-filename': Type.String({
      minLength: 1,
      pattern: '\\.([mM][bB]|[pP][mM])[tT][iI][lL][eE][sS]$'
    }),
    'x-chunk-index': Type.Integer({ minimum: 0 }),
    'x-total-chunks': Type.Integer({ minimum: 1 }),
    'x-target-folder': Type.Optional(Type.String())
  });

  const ConvertUploadFields = Type.Object({
    type: Type.Union([Type.Literal('s57'), Type.Literal('rnc')]),
    minzoom: Type.Optional(ZoomLevel),
    maxzoom: Type.Optional(ZoomLevel)
  });

  const EncAreaBody = Type.Object({
    // [west, south, east, north] in degrees; requestArea checks the ranges.
    bbox: Type.Array(Type.Number(), { minItems: 4, maxItems: 4 }),
    requester: Type.Optional(Type.String({ minLength: 1, maxLength: 100 }))
  });

  const ConvertLocalBody = Type.Object({
    type: Type.Union([Type.Literal('s57'), Type.Literal('rnc')]),
    // A folder or ZIP file on the Signal K server's own disk.
    path: Type.String({ minLength: 1, maxLength: 4096 }),
    minzoom: Type.Optional(ZoomLevel),
    maxzoom: Type.Optional(ZoomLevel)
  });

  const registerRoutes = (router: PluginRouter): void => {
    app.debug('** Registering API paths via registerWithRouter **');
    const readonly = accessRouter(router, 'readonly');
    const readwrite = accessRouter(router, 'readwrite');

    readwrite.post('/download-chart-locker', (req: Request, res: Response) => {
      const bb = Busboy({ headers: req.headers });

      const fields: Record<string, string> = {};
      bb.on('field', (name: string, value: string) => {
        fields[name] = value;
      });

      bb.on('finish', () => {
        const parsed = parseShape(DownloadChartLockerFields, fields, res);
        if (!parsed) {
          return;
        }
        const { url: downloadUrl, targetFolder, chartName } = parsed;

        // chartName becomes the on-disk filename in download-manager; a
        // value like `../../foo` would write outside the quarantine dir.
        const chartNameCheck = validateChartName(chartName);
        if (!chartNameCheck.valid) {
          res
            .status(400)
            .json({ success: false, error: `Invalid chart name: ${chartNameCheck.reason}` });
          return;
        }

        // Setup-failure cleanup state: if anything throws after the
        // quarantine dir exists but before the job owns it, the catch
        // below removes the orphan. Once createJob has returned, the
        // job's completion/failure listeners own the dir — the catch
        // must NOT touch it then.
        let stagedDir: string | null = null;
        let createdJobId: string | null = null;
        try {
          console.log(`Creating download job for: ${downloadUrl}`);
          console.log(`Target folder: ${targetFolder}`);

          const basePath = props.chartPath || defaultChartsPath;
          const targetDir = targetFolder === '/' ? basePath : path.join(basePath, targetFolder);

          if (!isWithinBase(targetDir, basePath)) {
            res.status(403).json({ success: false, error: 'Access denied: Invalid target folder' });
            return;
          }

          if (!fs.existsSync(targetDir)) {
            fs.mkdirSync(targetDir, { recursive: true });
          }

          // Stage the download in a per-job quarantine dir; promote on
          // job-completed so a crash mid-fetch never leaves a partial
          // .mbtiles in the live chart library. Per-job (unique) because
          // download jobs run concurrently: two downloads with the same
          // chart name must not share a dir, or the first to finish wipes
          // the workspace out from under the other mid-extraction.
          const quarantineDir = makeUniqueQuarantineDir(app.getDataDirPath(), chartName);
          stagedDir = quarantineDir;
          const jobId = downloadManager.createJob(downloadUrl, quarantineDir, chartName);
          createdJobId = jobId;

          const promoteListener = (job: DownloadJob): void => {
            if (job.id !== jobId) {
              return;
            }
            void (async () => {
              try {
                if (
                  job.status === 'completed' &&
                  job.extractedFiles &&
                  job.extractedFiles.length > 0
                ) {
                  try {
                    const staged = job.extractedFiles;
                    job.extractedFiles = await promoteCharts(quarantineDir, staged, targetDir);
                  } catch (promoteErr) {
                    app.error(
                      `Promotion failed for ${chartName}: ${
                        promoteErr instanceof Error ? promoteErr.message : String(promoteErr)
                      }`
                    );
                    return;
                  }
                  // The global job-completed handler runs against
                  // job.targetDir (the quarantine), so the chart it
                  // tried to enable is at a path that no longer
                  // exists. Re-do enable + refresh against the live
                  // target so the chart actually shows up.
                  const basePath = props.chartPath || defaultChartsPath;
                  const targetFolderRel = path.relative(basePath, targetDir);
                  for (const fileName of job.extractedFiles) {
                    const relativePath = targetFolderRel
                      ? path.join(targetFolderRel, fileName)
                      : fileName;
                    setChartEnabled(relativePath, true);
                  }
                  await refreshChartProviders();
                  for (const fileName of job.extractedFiles) {
                    const chartId = chartIdFromFilename(fileName);
                    if (chartProviders[chartId]) {
                      const chartData = sanitizeProvider(chartProviders[chartId], 2);
                      emitChartDelta(chartId, chartData);
                    }
                  }
                }
              } finally {
                cleanupQuarantineDir(quarantineDir);
                downloadManager.removeListener('job-completed', promoteListener);
                downloadManager.removeListener('job-failed', promoteListener);
              }
            })();
          };
          downloadManager.on('job-completed', promoteListener);
          downloadManager.on('job-failed', promoteListener);

          res.json({
            success: true,
            jobId: jobId,
            message: 'Download job created'
          });
        } catch (error) {
          if (stagedDir !== null && createdJobId === null) {
            cleanupQuarantineDir(stagedDir);
          }
          console.error('Error creating download job:', error);
          res.status(500).json({
            success: false,
            error:
              (error instanceof Error ? error.message : String(error)) ||
              'Failed to create download job'
          });
        }
      });

      req.pipe(bb);
    });

    readonly.get('/download-job/:jobId', (req: Request, res: Response) => {
      const jobId = (req.params as Record<string, string>).jobId;
      const job = downloadManager.getJob(jobId);

      if (!job) {
        res.status(404).json({ error: 'Job not found' });
        return;
      }

      res.json(job);
    });

    readonly.get('/download-jobs', (_req: Request, res: Response) => {
      const jobs = downloadManager.getAllJobs();
      res.json(jobs);
    });

    readwrite.post('/cancel-download/:jobId', (req: Request, res: Response) => {
      const { jobId } = req.params as Record<string, string>;

      if (!jobId) {
        res.status(400).json({ success: false, error: 'jobId is required' });
        return;
      }

      app.debug(`Cancelling download job: ${jobId}`);
      const result = downloadManager.cancelJob(jobId);

      if (result.success) {
        res.json({ success: true, message: 'Download cancelled successfully' });
      } else {
        res.status(400).json(result);
      }
    });

    router.get('/download', (req: Request, res: Response) => {
      const url = req.query.url as string | undefined;
      if (!url) {
        res.status(400).send('url parameter is required');
        return;
      }

      https
        .get(url, (response) => {
          if (
            response.statusCode &&
            response.statusCode >= 300 &&
            response.statusCode < 400 &&
            response.headers.location
          ) {
            res.redirect(response.headers.location);
            return;
          }
          if (response.statusCode !== 200) {
            res.status(response.statusCode ?? 500).send(`Failed to download file from ${url}`);
            return;
          }
          const disposition = response.headers['content-disposition'];
          let filename = 'download.zip';
          if (disposition && disposition.indexOf('attachment') !== -1) {
            const filenameRegex = /filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/;
            const matches = filenameRegex.exec(disposition);
            if (matches?.[1]) {
              filename = matches[1].replace(/['"]/g, '');
            }
          }
          res.setHeader('Content-Disposition', `attachment; filename=${filename}`);
          res.setHeader(
            'Content-Type',
            response.headers['content-type'] ?? 'application/octet-stream'
          );
          response.pipe(res);
        })
        .on('error', (err) => {
          console.error(`Error downloading file from ${url}`, err);
          res.status(500).send('Error downloading file');
        });
    });

    const hasKeptTiles = (catalogId: string): boolean => {
      try {
        return onlineTileStore?.hasTiles(catalogId) ?? false;
      } catch {
        // A damaged tile file must not stop the chart list loading.
        return false;
      }
    };

    readonly.get('/local-charts', async (_req: Request, res: Response) => {
      try {
        const chartPath = props.chartPath || defaultChartsPath;
        const charts = await scanChartsRecursively(chartPath);

        const allFolders = await scanAllFolders(chartPath);

        const foldersSet = new Set<string>();
        foldersSet.add('/');

        charts.forEach((chart) => {
          foldersSet.add(chart.folder);
        });

        allFolders.forEach((folder) => foldersSet.add(folder));

        const folders = Array.from(foldersSet).sort((a, b) => {
          if (a === '/') {
            return -1;
          }
          if (b === '/') {
            return 1;
          }
          return a.localeCompare(b);
        });

        const activeJobs = downloadManager.getActiveJobs();
        const downloadingFiles = new Set<string>();

        activeJobs.forEach((job) => {
          if (job.status === 'downloading' || job.status === 'extracting') {
            if (job.targetFiles && job.targetFiles.length > 0) {
              job.targetFiles.forEach((file) => downloadingFiles.add(file));
            }
          }
        });

        const convertingCharts = getConvertingCharts();
        const convertingFolders = new Set<string>();
        for (const chartNum of Object.keys(convertingCharts)) {
          convertingFolders.add(chartNum);
        }

        const chartsWithState = charts.map((chart) => {
          let converting = false;
          for (const num of convertingFolders) {
            if (chart.folder && chart.folder.includes(num)) {
              converting = true;
              break;
            }
          }
          const onlineEntry = chart.online
            ? onlineChartEntry(chart.online, resolveOnlineChart)
            : undefined;
          return {
            ...chart,
            enabled: isChartEnabled(chart.relativePath),
            folderEnabled: isFolderPathEnabled(chart.folder),
            downloading: downloadingFiles.has(chart.name),
            converting,
            ...(chart.online
              ? {
                  online: {
                    ...chart.online,
                    // False when the catalog no longer lists the entry (or
                    // hasn't downloaded yet): the file stays, but nothing
                    // is served for it.
                    available: onlineEntry !== undefined,
                    // Distinguishes "not in the catalog" from "no catalog yet"
                    // (first run offline, or a catalog this version can't read).
                    // A chart added by URL needs no catalog.
                    catalogLoaded: chart.online.custom !== undefined || hasCatalog(),
                    type: onlineEntry?.chart.type ?? null,
                    category: onlineEntry?.category ?? null,
                    temporal: onlineEntry?.temporal !== undefined,
                    keptOffline: onlineEntry ? offlineTileSource(onlineEntry) !== null : false,
                    areaDownload: onlineEntry ? allowsAreaDownload(onlineEntry) : false,
                    areaDownloadLimits: onlineEntry ? areaDownloadLimits(onlineEntry) : {},
                    // Read from the tile file rather than the catalog: deleting
                    // the chart deletes its tiles even once the catalog drops it.
                    keptTiles: hasKeptTiles(chart.online.catalogId),
                    chartId: chartIdFromFilename(path.basename(chart.relativePath)),
                    // A masked version is served only once the land index is built.
                    ...(chart.online.mask ? { maskReady: getLandIndex() !== null } : {}),
                    minzoom: onlineEntry?.chart.minzoom ?? null,
                    maxzoom: onlineEntry?.chart.maxzoom ?? null
                  }
                }
              : {})
          };
        });

        const folderStates = Object.fromEntries(
          folders.map((folder) => [
            folder,
            {
              enabled: isFolderEnabled(folder),
              effectiveEnabled: isFolderPathEnabled(folder)
            }
          ])
        );

        res.json({
          charts: chartsWithState,
          folders: folders,
          folderStates,
          basePath: chartPath
        });
      } catch (error) {
        console.error('Error listing local charts:', error);
        res.status(500).send('Error listing local charts');
      }
    });

    // The tiles kept for an online chart go with its last chart file. Only
    // on a delete made here: a chart folder that is briefly missing (an
    // unmounted card) must never cost the boat its offline tiles.
    const forgetOfflineTiles = async (basePath: string, catalogId: string): Promise<void> => {
      try {
        const stillUsed = (await findOnlineChartFiles(basePath, basePath, { strict: true })).some(
          (f) => f.catalogId === catalogId
        );
        if (stillUsed || !onlineTileProxy) {
          return;
        }
        await areaDownloader?.stop(catalogId);
        await areaExporter?.stop(catalogId);
        onlineTileProxy.forget(catalogId);
      } catch (err) {
        app.error(
          `Could not delete the kept tiles of ${catalogId}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    };

    // A shoreline download no masked version waits for any more is not finished.
    const cancelUnneededLandIndex = async (basePath: string): Promise<void> => {
      try {
        const { status } = landIndexState();
        if (
          (status === 'building' || status === 'failed') &&
          !(await findOnlineChartFiles(basePath, basePath, { strict: true })).some((f) => f.mask)
        ) {
          await deleteLandIndex();
        }
      } catch (err) {
        app.error(
          `Could not cancel the shoreline data download: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    };

    router.delete('/local-charts/:chartPath', async (req: Request, res: Response) => {
      const chartPathParam = decodeURIComponent((req.params as Record<string, string>).chartPath);
      try {
        const basePath = props.chartPath || defaultChartsPath;
        const fullPath = path.join(basePath, chartPathParam);

        if (!isWithinBase(fullPath, basePath)) {
          res.status(403).send('Access denied: Invalid path');
          return;
        }

        const fileName = path.basename(fullPath);

        const activeJobs = downloadManager.findJobsByTargetFile(fileName);
        activeJobs.forEach((job) => {
          app.debug(`Cancelling download job ${job.id} for file: ${fileName}`);
          downloadManager.cancelJob(job.id);
        });

        if (fs.existsSync(fullPath)) {
          const stat = await fs.promises.stat(fullPath);
          const deletedChartIds = stat.isDirectory()
            ? (await fs.promises.readdir(fullPath, { recursive: true }))
                .filter((f) => /\.(mbtiles|pmtiles)$/i.test(f))
                .map((f) => chartIdFromFilename(path.basename(f)))
            : [];
          const deletedCatalogIds = stat.isDirectory()
            ? (await findOnlineChartFiles(fullPath)).map((f) => f.catalogId)
            : isOnlineChartFile(fullPath)
              ? [readOnlineChartFile(fullPath)?.catalogId ?? '']
              : [];
          const before = chartProviders;
          if (stat.isDirectory()) {
            await fs.promises.rm(fullPath, { recursive: true, force: true });
            cleanupEmptyParents(fullPath, basePath);
          } else {
            await fs.promises.unlink(fullPath);
          }

          await refreshChartProviders();
          const chartId = chartIdFromFilename(path.basename(chartPathParam));
          // A folder takes every chart it held, an exchange set's S-102 chart too.
          emitProviderChanges(before);
          for (const catalogId of new Set(deletedCatalogIds.filter(Boolean))) {
            await forgetOfflineTiles(basePath, catalogId);
          }
          await cancelUnneededLandIndex(basePath);

          // Primary path: reverse-lookup by the on-disk filename. The
          // converter records this in the install record after a
          // successful conversion, so a chart whose filename was
          // rewritten by catalog title (chartNumber=2 →
          // Port_of_Rotterdam_…mbtiles) still gets its catalog
          // "Installed" badge cleared. A folder takes every chart it held: by
          // tracked path, and records from before paths were tracked by the
          // ids of its charts and its own name.
          if (stat.isDirectory()) {
            removeInstallsUnderFolder(chartPathParam);
            for (const id of [chartId, ...deletedChartIds]) {
              removeUntrackedInstall(id);
            }
          } else if (!removeInstallByFilename(chartPathParam)) {
            // Fall back to the legacy chartId/chartNumber heuristics
            // for charts installed before setInstallFilename existed.
            removeInstall(chartId);
            const chartNumberPart = chartId.replace(/^[A-Z]+-/, '');
            if (chartNumberPart !== chartId) {
              removeInstall(chartNumberPart);
            }
          }

          res.status(200).send('Chart deleted successfully');
        } else {
          await refreshChartProviders();
          const chartId = chartIdFromFilename(path.basename(chartPathParam));
          emitChartDelta(chartId, null);

          // Primary path: reverse-lookup by the on-disk filename. The
          // converter records this in the install record after a
          // successful conversion, so a chart whose filename was
          // rewritten by catalog title (chartNumber=2 →
          // Port_of_Rotterdam_…mbtiles) still gets its catalog
          // "Installed" badge cleared.
          if (!removeInstallByFilename(chartPathParam)) {
            // Fall back to the legacy chartId/chartNumber heuristics
            // for charts installed before setInstallFilename existed.
            removeInstall(chartId);
            const chartNumberPart = chartId.replace(/^[A-Z]+-/, '');
            if (chartNumberPart !== chartId) {
              removeInstall(chartNumberPart);
            }
          }

          res.status(200).send('Chart deletion processed');
        }
      } catch (error) {
        console.error(`Error deleting chart:`, error);
        res.status(500).send('Error deleting chart');
      }
    });

    readwrite.post('/folders', async (req: Request, res: Response) => {
      const body = parseBody(FolderCreateBody, req, res);
      if (!body) {
        return;
      }
      const { folderPath } = body;

      app.debug(`Create folder request - folderPath: ${folderPath}`);

      try {
        const basePath = props.chartPath || defaultChartsPath;
        const fullPath = path.join(basePath, folderPath);

        app.debug(`Create folder - basePath: ${basePath}, fullPath: ${fullPath}`);

        if (!isWithinBase(fullPath, basePath)) {
          app.debug('Create folder failed: path traversal attempt');
          res.status(403).send('Access denied: Invalid path');
          return;
        }

        await fs.promises.mkdir(fullPath, { recursive: true });
        app.debug(`Folder created successfully: ${fullPath}`);
        res.status(200).json({ success: true, message: 'Folder created successfully' });
      } catch (error) {
        app.error(
          'Error creating folder: ' + (error instanceof Error ? error.message : String(error))
        );
        res
          .status(500)
          .send(
            'Error creating folder: ' + (error instanceof Error ? error.message : String(error))
          );
      }
    });

    router.delete('/folders/:folderPath', async (req: Request, res: Response) => {
      const folderPathParam = decodeURIComponent((req.params as Record<string, string>).folderPath);

      try {
        const basePath = props.chartPath || defaultChartsPath;
        const fullPath = path.join(basePath, folderPathParam);

        if (!isWithinBase(fullPath, basePath)) {
          res.status(403).send('Access denied: Invalid path');
          return;
        }

        if (path.normalize(fullPath) === path.normalize(basePath)) {
          res.status(403).send('Cannot delete the root chart directory');
          return;
        }

        if (!fs.existsSync(fullPath)) {
          res.status(404).send('Folder not found');
          return;
        }

        const contents = await fs.promises.readdir(fullPath);
        if (contents.length > 0) {
          res.status(400).send('Folder is not empty');
          return;
        }

        await fs.promises.rmdir(fullPath);
        removeFolderState(folderPathParam);
        res.status(200).json({ success: true, message: 'Folder deleted successfully' });
      } catch (error) {
        console.error('Error deleting folder:', error);
        res.status(500).send('Error deleting folder');
      }
    });

    router.post('/folders/toggle', async (req: Request, res: Response) => {
      const body = parseBody(FolderToggleBody, req, res);
      if (!body) {
        return;
      }
      const { folderPath, enabled } = body;

      try {
        const basePath = props.chartPath || defaultChartsPath;
        const fullPath = path.join(basePath, folderPath);

        if (!isWithinBase(fullPath, basePath)) {
          res.status(403).send('Access denied: Invalid path');
          return;
        }

        if (path.normalize(fullPath) === path.normalize(basePath)) {
          res.status(400).send('Cannot toggle the root folder');
          return;
        }

        if (!fs.existsSync(fullPath)) {
          res.status(404).send('Folder not found');
          return;
        }

        if (!fs.statSync(fullPath).isDirectory()) {
          res.status(400).send('Not a folder');
          return;
        }

        // Diff providers before/after the refresh: a folder toggle can affect
        // many charts (including nested folders), while charts that are
        // individually disabled stay absent on both sides and emit no delta.
        const before = chartProviders;
        setFolderEnabled(folderPath, enabled);
        await refreshChartProviders();

        const chartsAffected = emitProviderChanges(before);

        app.debug(
          `Folder ${folderPath} set to ${enabled ? 'enabled' : 'disabled'} (${chartsAffected} chart delta(s))`
        );

        res.status(200).json({
          success: true,
          message: `Folder ${enabled ? 'enabled' : 'disabled'}`,
          folderPath,
          enabled,
          chartsAffected
        });
      } catch (error) {
        console.error('Error toggling folder state:', error);
        res.status(500).send('Error toggling folder state');
      }
    });

    router.post('/charts/:chartPath/toggle', async (req: Request, res: Response) => {
      const chartPathParam = decodeURIComponent((req.params as Record<string, string>).chartPath);
      const body = parseBody(ChartToggleBody, req, res);
      if (!body) {
        return;
      }
      const { enabled } = body;

      try {
        // An exchange set's folder is the source of several charts (its S-101 and S-102
        // charts), so the deltas come from what the refresh changed, not from the path.
        const before = chartProviders;
        setChartEnabled(chartPathParam, enabled);
        await refreshChartProviders();
        const chartsAffected = emitProviderChanges(before);

        app.debug(
          `Chart ${chartPathParam} set to ${enabled ? 'enabled' : 'disabled'} (${String(chartsAffected)} chart delta(s))`
        );

        res
          .status(200)
          .json({ success: true, message: `Chart ${enabled ? 'enabled' : 'disabled'}` });
      } catch (error) {
        console.error('Error toggling chart state:', error);
        res.status(500).send('Error toggling chart state');
      }
    });

    router.post('/move-chart', async (req: Request, res: Response) => {
      const body = parseBody(MoveChartBody, req, res);
      if (!body) {
        return;
      }
      const { chartPath: chartPathBody, targetFolder } = body;

      app.debug(`Move chart request: chartPath=${chartPathBody}, targetFolder=${targetFolder}`);

      try {
        const basePath = props.chartPath || defaultChartsPath;
        const sourcePath = path.join(basePath, chartPathBody);
        app.debug(`Source path: ${sourcePath}`);

        const filename = path.basename(chartPathBody);

        let targetPath: string;
        if (targetFolder === '/') {
          targetPath = path.join(basePath, filename);
        } else {
          targetPath = path.join(basePath, targetFolder, filename);
        }
        app.debug(`Target path: ${targetPath}`);

        if (!arePairWithinBase(sourcePath, targetPath, basePath)) {
          res.status(403).send('Access denied: Invalid path');
          return;
        }

        if (!fs.existsSync(sourcePath)) {
          app.error(`Chart not found at: ${sourcePath}`);
          res.status(404).send('Chart not found');
          return;
        }

        // A rename over an existing file would silently replace that chart.
        if (targetPath !== sourcePath && fs.existsSync(targetPath)) {
          res.status(409).send('A chart with this name already exists in the target folder');
          return;
        }

        const targetDir = path.dirname(targetPath);
        if (!fs.existsSync(targetDir)) {
          app.debug(`Creating target directory: ${targetDir}`);
          await fs.promises.mkdir(targetDir, { recursive: true });
        }

        // Before the move: a refresh while it runs would otherwise leave nothing to announce.
        const before = chartProviders;
        await moveChartWithCells(basePath, sourcePath, targetPath);
        app.debug(`Moved chart from ${sourcePath} to ${targetPath}`);

        // Update any catalog-install record that points at the old
        // path so a later delete still clears the catalog "Installed"
        // badge by reverse-lookup.
        const newRelative = path.relative(basePath, targetPath);
        renameInstallFilename(chartPathBody, newRelative);

        await refreshChartProviders();

        // The move can hide charts from serving (target folder disabled), an exchange set's
        // S-102 chart with its set: those are retracted so v2 clients keep no entry whose
        // files now 404. The charts still served are announced again from their new place.
        emitProviderChanges(before);

        res.status(200).json({ success: true, message: 'Chart moved successfully' });
      } catch (error) {
        app.error(
          'Error moving chart: ' + (error instanceof Error ? error.message : String(error))
        );
        res
          .status(500)
          .send('Error moving chart: ' + (error instanceof Error ? error.message : String(error)));
      }
    });

    router.post('/rename-chart', async (req: Request, res: Response) => {
      const body = parseBody(RenameChartBody, req, res);
      if (!body) {
        return;
      }
      const { chartPath: chartPathBody, newName } = body;

      app.debug(`Rename chart request: chartPath=${chartPathBody}, newName=${newName}`);

      // Only an MBTiles file can take an .mbtiles name. Online charts are
      // renamed through /chart-metadata; renaming their file here would
      // hide them from discovery.
      if (!/\.mbtiles$/i.test(chartPathBody)) {
        res.status(400).send('Only MBTiles charts can be renamed this way');
        return;
      }

      // Schema enforced the .mbtiles suffix; this guard rejects path
      // injection inside the stem (`../foo.mbtiles`, `a/b.mbtiles`, …).
      const nameWithoutExt = newName.replace(/\.mbtiles$/, '');
      if (
        nameWithoutExt.includes('..') ||
        nameWithoutExt.includes('/') ||
        nameWithoutExt.includes('\\')
      ) {
        res.status(400).send('Invalid chart name');
        return;
      }

      try {
        const basePath = props.chartPath || defaultChartsPath;
        const sourcePath = path.join(basePath, chartPathBody);
        app.debug(`Source path: ${sourcePath}`);

        const folder = path.dirname(chartPathBody);
        const targetPath = path.join(basePath, folder, newName);
        app.debug(`Target path: ${targetPath}`);

        if (!arePairWithinBase(sourcePath, targetPath, basePath)) {
          res.status(403).send('Access denied: Invalid path');
          return;
        }

        if (!fs.existsSync(sourcePath)) {
          app.error(`Chart not found at: ${sourcePath}`);
          res.status(404).send('Chart not found');
          return;
        }

        if (fs.existsSync(targetPath)) {
          res.status(400).send('A chart with this name already exists in the same folder');
          return;
        }

        // Before the move: a refresh while it runs would otherwise leave nothing to announce.
        const before = chartProviders;
        await moveChartWithCells(basePath, sourcePath, targetPath);
        app.debug(`Renamed chart from ${sourcePath} to ${targetPath}`);

        // Patch the MBTiles `metadata.name` row to match the new label
        // so consumers (Freeboard-SK, OpenCPN-Web) display the renamed
        // chart by its new name and not the stale value the converter (or
        // an earlier rename) wrote. Best-effort — a failure here doesn't
        // abort the rename, the file move already succeeded.
        try {
          const dnResult = await setMbtilesDisplayName(targetPath, nameWithoutExt, undefined, {
            onMessage: (m) => app.debug(`rename-chart: ${m}`)
          });
          if (!dnResult.ok) {
            console.warn(
              `[charts-provider] WARNING: ${dnResult.message} (${path.basename(targetPath)})`
            );
          }
        } catch (mdErr) {
          app.debug(
            `rename-chart metadata patch threw: ${mdErr instanceof Error ? mdErr.message : String(mdErr)}`
          );
        }

        // Update any catalog-install record that points at the old
        // path so a later delete still clears the catalog "Installed"
        // badge by reverse-lookup.
        const newRelative = path.relative(basePath, targetPath);
        renameInstallFilename(chartPathBody, newRelative);

        await refreshChartProviders();

        // The new name can take or free an exchange set's `<set>-s102` identifier, which then
        // moves that S-102 chart: announced too, with the renamed chart.
        emitProviderChanges(before);

        res.status(200).json({ success: true, message: 'Chart renamed successfully' });
      } catch (error) {
        app.error(
          'Error renaming chart: ' + (error instanceof Error ? error.message : String(error))
        );
        res
          .status(500)
          .send(
            'Error renaming chart: ' + (error instanceof Error ? error.message : String(error))
          );
      }
    });

    // List MBTiles that the loader dropped for missing `metadata.bounds`
    // but that have a valid tile pyramid — the Manage UI surfaces these
    // with a Repair action. Mirrors /local-charts' base-path resolution and
    // error shape.
    readonly.get('/repairable-charts', async (_req: Request, res: Response) => {
      try {
        const basePath = props.chartPath || defaultChartsPath;
        const repairable = await findRepairableCharts(basePath);
        res.json({ repairable, basePath });
      } catch (error) {
        console.error('Error listing repairable charts:', error);
        res.status(500).send('Error listing repairable charts');
      }
    });

    // Derive the missing metadata from the tile pyramid and write it into
    // the file so the chart loads. Mirrors /rename-chart: path-safety guard,
    // existence check, metadata write, refresh + delta. The read-only reader
    // used to derive values is closed before the writer opens.
    router.post('/repair-chart', async (req: Request, res: Response) => {
      const body = parseBody(RepairChartBody, req, res);
      if (!body) {
        return;
      }
      const { chartPath: chartPathBody } = body;
      app.debug(`Repair chart request: chartPath=${chartPathBody}`);

      try {
        const basePath = props.chartPath || defaultChartsPath;
        const sourcePath = path.join(basePath, chartPathBody);

        if (!isWithinBase(sourcePath, basePath)) {
          res.status(403).send('Access denied: Invalid path');
          return;
        }

        if (!fs.existsSync(sourcePath)) {
          app.error(`Chart not found at: ${sourcePath}`);
          res.status(404).send('Chart not found');
          return;
        }

        // Re-derive from a fresh read-only reader, then close it before the
        // writer opens — two handles on one sqlite file race on the lock.
        const reader = await openMbtilesReader(sourcePath);
        let derived;
        try {
          if (!reader.hasTiles()) {
            res.status(422).json({ error: 'Chart has no tiles — cannot derive metadata' });
            return;
          }
          const bounds = reader.deriveBoundsFromTiles();
          const zoom = reader.getZoomRangeFromTiles();
          if (!bounds || !zoom) {
            res.status(422).json({ error: 'Could not derive bounds from tiles' });
            return;
          }
          const format = reader.sniffFormatFromTiles() ?? reader.getInfo().format ?? 'png';
          const tileSize = format === 'pbf' ? undefined : reader.getTilePixelSize();
          derived = {
            bounds,
            minzoom: zoom.minzoom,
            maxzoom: zoom.maxzoom,
            format,
            ...(tileSize !== undefined && tileSize !== 256 ? { tileSize } : {})
          };
        } finally {
          reader.close();
        }

        const result = await repairMbtilesMetadata(sourcePath, derived, {
          onMessage: (m) => app.debug(`repair-chart: ${m}`)
        });
        if (!result.ok) {
          console.warn(
            `[charts-provider] WARNING: ${result.message} (${path.basename(sourcePath)})`
          );
          res.status(500).json({ error: result.message });
          return;
        }

        if (derived.tileSize !== undefined && derived.tileSize !== 256) {
          console.warn(
            `[charts-provider] ${path.basename(sourcePath)} uses ${derived.tileSize}px tiles; ` +
              `Freeboard-SK renders charts at 256px and needs its own tileSize support to ` +
              `display this correctly.`
          );
        }

        await refreshChartProviders();

        // Case-insensitive strip so a repaired FOO.MBTILES still matches the
        // chartProviders key the loader derives (also case-insensitive).
        const chartId = path.basename(chartPathBody).replace(/\.mbtiles$/i, '');
        if (chartProviders[chartId]) {
          const chartData = sanitizeProvider(chartProviders[chartId], 2);
          emitChartDelta(chartId, chartData);
        }

        res.status(200).json({
          success: true,
          chartId,
          written: result.written,
          skipped: result.skipped
        });
      } catch (error) {
        app.error(
          'Error repairing chart: ' + (error instanceof Error ? error.message : String(error))
        );
        res
          .status(500)
          .send(
            'Error repairing chart: ' + (error instanceof Error ? error.message : String(error))
          );
      }
    });

    router.put('/chart-metadata/:chartPath', async (req: Request, res: Response) => {
      const chartPathParam = decodeURIComponent((req.params as Record<string, string>).chartPath);
      const body = parseBody(ChartMetadataBody, req, res);
      if (!body) {
        return;
      }
      const { name, defaultOpacity } = body;

      try {
        const basePath = props.chartPath || defaultChartsPath;
        const fullPath = path.join(basePath, chartPathParam);

        if (!isWithinBase(fullPath, basePath)) {
          res.status(403).send('Access denied: Invalid path');
          return;
        }

        if (!fs.existsSync(fullPath)) {
          res.status(404).send('Chart not found');
          return;
        }

        if (isOnlineChartFile(fullPath)) {
          // An online chart's name and opacity live in its .onlinechart.json file.
          if (!updateOnlineChartFile(fullPath, { name, defaultOpacity })) {
            res.status(400).send('Unreadable online chart file');
            return;
          }
          await refreshChartProviders();
          const onlineId = chartIdFromFilename(path.basename(chartPathParam));
          if (chartProviders[onlineId]) {
            emitChartDelta(onlineId, sanitizeProvider(chartProviders[onlineId], 2));
          }
          res.json({ success: true, message: 'Chart updated' });
          return;
        }

        if (!fullPath.endsWith('.mbtiles')) {
          res.status(400).send('Metadata editing only available for MBTiles charts');
          return;
        }
        if (defaultOpacity !== undefined) {
          res.status(400).send('A default opacity can only be set on online charts');
          return;
        }

        const db = new DatabaseSync(fullPath);

        try {
          const description = 'USER MODIFIED - DO NOT DISTRIBUTE - PERSONAL USE ONLY';

          db.prepare('UPDATE metadata SET value = ? WHERE name = ?').run(name, 'name');
          db.prepare('UPDATE metadata SET value = ? WHERE name = ?').run(
            description,
            'description'
          );

          app.debug(`Chart metadata updated: ${chartPathParam} - New name: ${name}`);
        } finally {
          db.close();
        }

        await refreshChartProviders();

        const chartId = chartIdFromFilename(path.basename(chartPathParam));
        if (chartProviders[chartId]) {
          const chartData = sanitizeProvider(chartProviders[chartId], 2);
          emitChartDelta(chartId, chartData);
          app.debug(`Delta emitted for metadata update: ${chartId}`);
        }

        res.json({ success: true, message: 'Chart metadata updated successfully' });
      } catch (error) {
        console.error('Error updating chart metadata:', error);
        res.status(500).send('Error updating chart metadata');
      }
    });

    readonly.get('/chart-file/:chartPath', (req: Request, res: Response) => {
      const basePath = props.chartPath || defaultChartsPath;
      const fullPath = path.join(basePath, (req.params as Record<string, string>).chartPath);
      if (!isWithinBase(fullPath, basePath) || !/\.mbtiles$/i.test(fullPath)) {
        res.status(403).send('Only an MBTiles chart in the chart folder can be downloaded');
        return;
      }
      // The chart folder may sit under ~/.signalk, which send() would
      // refuse as a dotfile; the path was checked above.
      res.download(fullPath, path.basename(fullPath), { dotfiles: 'allow' }, (err?: Error) => {
        if (!err) {
          return;
        }
        if (res.headersSent) {
          // A read failing mid-file would otherwise leave the browser
          // waiting for the rest of it.
          res.destroy();
        } else {
          res.status(404).send('Chart not found');
        }
      });
    });

    readonly.get('/chart-metadata/:chartPath', async (req: Request, res: Response) => {
      const chartPathParam = decodeURIComponent((req.params as Record<string, string>).chartPath);

      try {
        const basePath = props.chartPath || defaultChartsPath;
        const fullPath = path.join(basePath, chartPathParam);

        if (!isWithinBase(fullPath, basePath)) {
          res.status(403).send('Access denied: Invalid path');
          return;
        }

        if (!fs.existsSync(fullPath)) {
          res.status(404).send('Chart not found');
          return;
        }

        if (isOnlineChartFile(fullPath)) {
          const file = readOnlineChartFile(fullPath);
          const entry = file ? onlineChartEntry(file, resolveOnlineChart) : undefined;
          const masks: Partial<Record<ChartMask, boolean>> = {};
          if (file && entry && isMaskable(file, entry)) {
            for (const mask of Object.keys(MASK_LABELS) as ChartMask[]) {
              masks[mask] = (await maskedVersionFiles(file.catalogId, mask)).length > 0;
            }
          }
          res.json({
            name: file?.name,
            catalogId: file?.catalogId,
            available: entry !== undefined,
            // The file's own opacity, and the catalog's it falls back to.
            defaultOpacity: file?.defaultOpacity,
            catalogOpacity: entry?.chart.defaultOpacity,
            ...(file?.mask ? { mask: file.mask } : {}),
            // Which masked versions exist, for a chart that can have them.
            ...(Object.keys(masks).length > 0 ? { masks } : {}),
            ...(entry
              ? {
                  description: entry.description,
                  provider: entry.provider,
                  attribution: file?.mask
                    ? `${entry.attribution}; ${LAND_ATTRIBUTION}`
                    : entry.attribution,
                  license: entry.license,
                  licenseUrl: entry.licenseUrl,
                  type: entry.chart.type,
                  url: entry.chart.url,
                  layers: entry.chart.layers
                }
              : {})
          });
          return;
        }

        if (/\.pmtiles$/i.test(fullPath)) {
          const reader = await PMTilesReader.open(fullPath);
          try {
            res.json(pmtilesMetadataView(reader));
          } finally {
            await reader.close();
          }
          return;
        }

        if (!fullPath.endsWith('.mbtiles')) {
          res.status(400).send('Metadata only available for MBTiles and PMTiles charts');
          return;
        }

        const db = new DatabaseSync(fullPath, { readOnly: true });

        try {
          const rows = db.prepare('SELECT name, value FROM metadata').all() as Array<{
            name: string;
            value: string;
          }>;

          const metadata: Record<string, unknown> = {};
          rows.forEach((row) => {
            metadata[row.name] = row.value;
          });

          try {
            const countRow = db.prepare('SELECT COUNT(*) as count FROM map').get() as
              { count: number } | undefined;
            if (countRow) {
              metadata.tileCount = countRow.count;
            }
          } catch {
            try {
              const countRow = db.prepare('SELECT COUNT(*) as count FROM tiles').get() as
                { count: number } | undefined;
              if (countRow) {
                metadata.tileCount = countRow.count;
              }
            } catch {
              // If both fail, silently omit tile count
            }
          }

          res.json(metadata);
        } finally {
          db.close();
        }
      } catch (error) {
        console.error('Error fetching chart metadata:', error);
        res.status(500).send('Error fetching chart metadata');
      }
    });

    readwrite.post('/upload', (req: Request, res: Response) => {
      try {
        const bb = Busboy({ headers: req.headers });
        const basePath = props.chartPath || defaultChartsPath;
        // Per-request quarantine dir: every uploaded `.mbtiles` is
        // streamed here first, then atomically promoted on `finish`.
        // A crashed/aborted request leaves the partial files in the
        // quarantine for the startup sweep to wipe, never in basePath.
        const quarantineDir = makeUniqueQuarantineDir(app.getDataDirPath(), 'upload');
        const uploadedFiles: string[] = [];
        const writePromises: Promise<void>[] = [];
        const fields: Record<string, string> = {};
        let traversalRejected = false;

        bb.on('field', (fieldname: string, value: string) => {
          fields[fieldname] = value;
        });

        bb.on(
          'file',
          (_fieldname: string, file: NodeJS.ReadableStream, info: { filename: string }) => {
            const { filename } = info;

            if (!/\.(mbtiles|pmtiles)$/i.test(filename)) {
              (file as NodeJS.ReadableStream & { resume(): void }).resume();
              return;
            }

            const targetFolder = fields.targetFolder ?? '';
            let uploadPath = basePath;
            if (targetFolder && targetFolder !== '/') {
              uploadPath = path.join(basePath, targetFolder);
            }

            // Reject path-traversal in either the targetFolder or the
            // upload's own filename (`filename: '../etc/passwd'`).
            // Resolve against basePath even though we stage in the
            // quarantine — the *intended* destination is what matters
            // for the access-control check.
            if (
              !isWithinBase(path.join(uploadPath, filename), basePath) ||
              path.basename(filename) !== filename
            ) {
              traversalRejected = true;
              (file as NodeJS.ReadableStream & { resume(): void }).resume();
              return;
            }

            const stagedPath = path.join(quarantineDir, filename);
            app.debug(`Staging upload: ${filename} -> ${stagedPath}`);

            const writeStream = fs.createWriteStream(stagedPath);
            file.pipe(writeStream);

            const writePromise = new Promise<void>((resolve, reject) => {
              writeStream.on('finish', () => {
                uploadedFiles.push(filename);
                app.debug(`Upload staged successfully: ${filename}`);
                resolve();
              });

              writeStream.on('error', (err: Error) => {
                app.error(`Error staging file ${filename}: ${err.message}`);
                reject(err);
              });
            });

            // Observe the rejection now: Promise.all only attaches in the
            // 'finish' handler, which never fires on an aborted request —
            // a staging failure there would otherwise surface as a
            // process-level unhandled rejection.
            writePromise.catch(() => undefined);
            writePromises.push(writePromise);
          }
        );

        bb.on('finish', () => {
          void (async () => {
            // Validate fields here (after busboy has handed every one to
            // us). The 'file' handler already used `fields.targetFolder`
            // to decide upload paths; doing the schema check on `finish`
            // also lets us include 'targetFolder' rules in the validator.
            const parsed = parseShape(UploadFields, fields, res);
            if (!parsed) {
              cleanupQuarantineDir(quarantineDir);
              return;
            }
            const { targetFolder = '' } = parsed;

            if (traversalRejected) {
              cleanupQuarantineDir(quarantineDir);
              res.status(403).json({ success: false, error: 'Access denied: Invalid upload path' });
              return;
            }

            try {
              await Promise.all(writePromises);

              if (uploadedFiles.length > 0) {
                const promoteTarget =
                  targetFolder && targetFolder !== '/'
                    ? path.join(basePath, targetFolder)
                    : basePath;
                // The earlier per-file `isWithinBase` check ran against
                // each filename joined with the *raw* `fields.targetFolder`,
                // before busboy had handed us every field. The actual
                // promotion target is computed here from the *parsed*
                // value, so re-check containment before we move staged
                // files anywhere — a malformed targetFolder mustn't be
                // able to slip through and direct the promotion outside
                // basePath.
                if (!isWithinBase(promoteTarget, basePath)) {
                  cleanupQuarantineDir(quarantineDir);
                  res
                    .status(403)
                    .json({ success: false, error: 'Access denied: Invalid upload path' });
                  return;
                }
                const saved = await promoteCharts(quarantineDir, uploadedFiles, promoteTarget);

                await finalizeUploadedFiles(saved, targetFolder, basePath);

                res.status(200).json({
                  success: true,
                  message: `${saved.length} file(s) uploaded successfully`,
                  files: saved
                });
              } else {
                res.status(400).send('No valid .mbtiles or .pmtiles files uploaded');
              }
            } catch (error) {
              app.error(
                'Error completing file uploads: ' +
                  (error instanceof Error ? error.message : String(error))
              );
              res.status(500).send('Error completing file uploads');
            } finally {
              cleanupQuarantineDir(quarantineDir);
            }
          })();
        });

        // An aborted request or a Busboy parse error never reaches
        // 'finish', which owns the normal cleanup — without these the
        // staged files stay on disk and the dir stays registered as
        // active (so the startup sweep skips it) until a full server
        // restart. cleanupQuarantineDir is idempotent, so a late abort
        // racing the finish path is harmless.
        bb.on('error', (err: unknown) => {
          app.error('Upload stream error: ' + (err instanceof Error ? err.message : String(err)));
          cleanupQuarantineDir(quarantineDir);
          if (!res.headersSent) {
            res.status(400).send('Malformed upload');
          }
        });
        req.on('aborted', () => {
          app.debug('Upload request aborted by client');
          cleanupQuarantineDir(quarantineDir);
        });

        req.pipe(bb);
      } catch (error) {
        app.error(
          'Error uploading charts: ' + (error instanceof Error ? error.message : String(error))
        );
        res.status(500).send('Error uploading charts');
      }
    });

    // Upload a ZIP of charts: the archive is staged in quarantine, every
    // `.mbtiles` entry is extracted (flattened to basenames), and only then
    // are the results promoted into the target folder. The ZIP itself is
    // never kept — it's a transport container, not a chart.
    //
    // Same quarantine discipline as `/upload`: an aborted or malformed
    // request leaves bytes only in the quarantine dir, never in the live
    // chart library, and the startup sweep reclaims whatever a crash left.
    readwrite.post('/upload-zip', (req: Request, res: Response) => {
      try {
        const bb = Busboy({
          headers: req.headers,
          limits: { fileSize: MAX_ZIP_UPLOAD_BYTES, files: 1 }
        });
        const basePath = props.chartPath || defaultChartsPath;
        const quarantineDir = makeUniqueQuarantineDir(app.getDataDirPath(), 'upload-zip');
        const fields: Record<string, string> = {};
        let stagedZipPath: string | null = null;
        let stagedZipName = '';
        let writePromise: Promise<void> | null = null;
        let truncated = false;

        bb.on('field', (fieldname: string, value: string) => {
          fields[fieldname] = value;
        });

        bb.on(
          'file',
          (_fieldname: string, file: NodeJS.ReadableStream, info: { filename: string }) => {
            const { filename } = info;

            // Only the first ZIP is taken; anything else is drained so
            // busboy can still reach 'finish'.
            if (!/\.zip$/i.test(filename) || stagedZipPath !== null) {
              (file as NodeJS.ReadableStream & { resume(): void }).resume();
              return;
            }

            // The archive's own name never reaches the chart library — the
            // promoted names come from the entries inside it — so a fixed
            // staging name sidesteps traversal entirely rather than
            // validating an attacker-controlled one.
            stagedZipName = path.basename(filename);
            const stagedPath = path.join(quarantineDir, 'upload.zip');
            stagedZipPath = stagedPath;
            app.debug(`Staging ZIP upload: ${filename} -> ${stagedPath}`);

            // busboy truncates at the size limit and emits 'limit' rather
            // than erroring; without this the handler would happily try to
            // open a half-written archive.
            (file as NodeJS.ReadableStream & { on(ev: string, cb: () => void): void }).on(
              'limit',
              () => {
                truncated = true;
              }
            );

            const writeStream = fs.createWriteStream(stagedPath);
            file.pipe(writeStream);

            writePromise = new Promise<void>((resolve, reject) => {
              writeStream.on('finish', () => resolve());
              writeStream.on('error', (err: Error) => {
                app.error(`Error staging ZIP ${filename}: ${err.message}`);
                reject(err);
              });
            });
            // Observe the rejection now — Promise handling below only
            // attaches on 'finish', which never fires on an aborted request.
            writePromise.catch(() => undefined);
          }
        );

        bb.on('finish', () => {
          void (async () => {
            try {
              const parsed = parseShape(UploadZipFields, fields, res);
              if (!parsed) {
                return;
              }
              const { targetFolder = '' } = parsed;

              if (stagedZipPath === null) {
                res.status(400).json({ success: false, error: 'No ZIP file uploaded' });
                return;
              }
              if (truncated) {
                res.status(413).json({
                  success: false,
                  error: `ZIP exceeds the ${MAX_ZIP_UPLOAD_BYTES / (1024 * 1024 * 1024)} GB upload limit`
                });
                return;
              }

              const promoteTarget =
                targetFolder && targetFolder !== '/' ? path.join(basePath, targetFolder) : basePath;
              if (!isWithinBase(promoteTarget, basePath)) {
                res
                  .status(403)
                  .json({ success: false, error: 'Access denied: Invalid upload path' });
                return;
              }

              if (writePromise) {
                await writePromise;
              }

              // Extract beside the archive, inside the same quarantine dir.
              const convertible = await extractAndPromoteZip(
                stagedZipPath,
                quarantineDir,
                stagedZipName,
                targetFolder,
                promoteTarget,
                basePath,
                res
              );
              if (convertible) {
                convertStagedUpload(stagedZipPath, stagedZipName, convertible, promoteTarget, res);
              }
            } catch (error) {
              app.error(
                'Error completing ZIP upload: ' +
                  (error instanceof Error ? error.message : String(error))
              );
              if (!res.headersSent) {
                // Staging the archive and promoting the extracted charts both
                // write to disk, so ENOSPC can surface here too — same
                // reasoning as the extraction branch above.
                if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
                  res.status(507).json({
                    success: false,
                    error: 'Not enough free disk space to complete this upload.'
                  });
                } else {
                  res.status(500).json({ success: false, error: 'Error completing ZIP upload' });
                }
              }
            } finally {
              cleanupQuarantineDir(quarantineDir);
            }
          })();
        });

        bb.on('error', (err: unknown) => {
          app.error(
            'ZIP upload stream error: ' + (err instanceof Error ? err.message : String(err))
          );
          cleanupQuarantineDir(quarantineDir);
          if (!res.headersSent) {
            res.status(400).json({ success: false, error: 'Malformed upload' });
          }
        });
        req.on('aborted', () => {
          app.debug('ZIP upload request aborted by client');
          cleanupQuarantineDir(quarantineDir);
        });

        req.pipe(bb);
      } catch (error) {
        app.error(
          'Error uploading chart ZIP: ' + (error instanceof Error ? error.message : String(error))
        );
        res.status(500).json({ success: false, error: 'Error uploading chart ZIP' });
      }
    });

    // Chunked upload for large files — each chunk is a short-lived request that
    // stays well within Node's server.requestTimeout (default 300s in Node 18+).
    readwrite.put('/upload-chunk', (req: Request, res: Response) => {
      try {
        // Headers are pulled from req.headers as a plain object; node
        // already lowercases the names, so picking the four we care
        // about by-name is safe. parseShape coerces the numeric ones
        // (`x-chunk-index`, `x-total-chunks`) from string to integer.
        const headerFields = {
          'x-upload-filename': req.headers['x-upload-filename'],
          'x-chunk-index': req.headers['x-chunk-index'],
          'x-total-chunks': req.headers['x-total-chunks'],
          'x-target-folder': req.headers['x-target-folder']
        };
        const parsed = parseShape(UploadChunkHeaders, headerFields, res);
        if (!parsed) {
          return;
        }
        const filename = parsed['x-upload-filename'];
        const chunkIndex = parsed['x-chunk-index'];
        const totalChunks = parsed['x-total-chunks'];
        const targetFolder = parsed['x-target-folder'] ?? '/';

        const basePath = props.chartPath || defaultChartsPath;
        let uploadPath = basePath;
        if (targetFolder && targetFolder !== '/') {
          uploadPath = path.join(basePath, targetFolder);
        }

        const finalPath = path.join(uploadPath, filename);

        // Reject path-traversal via either header. Catches `'../foo.mbtiles'`
        // as a filename and `'../etc'` as a target-folder, both of which
        // would otherwise resolve outside the chart root. Re-check
        // basename to catch any traversal in the filename header itself
        // even though arePairWithinBase already handled the resolved
        // path — defense in depth before we use it as a path segment
        // inside the quarantine dir.
        if (
          !arePairWithinBase(finalPath, finalPath, basePath) ||
          path.basename(filename) !== filename
        ) {
          res.status(403).json({ error: 'Access denied: Invalid upload path' });
          return;
        }

        // Stage chunked uploads in a per-filename quarantine dir.  All
        // chunks append to a single staged file there; only the final
        // chunk promotes it to the live `uploadPath`. A crash mid-upload
        // therefore can never leave a half-built `.mbtiles` in the
        // chart library — the startup sweep wipes the quarantine.
        const quarantineDir = makeQuarantineDir(app.getDataDirPath(), `chunk-${filename}`);
        const stagedPath = path.join(quarantineDir, filename);

        const writeStream = fs.createWriteStream(stagedPath, {
          flags: chunkIndex === 0 ? 'w' : 'a'
        });

        req.pipe(writeStream);

        writeStream.on('finish', () => {
          void (async () => {
            try {
              if (chunkIndex + 1 < totalChunks) {
                app.debug(`Chunk ${chunkIndex + 1}/${totalChunks} for ${filename}`);
                res.json({ received: chunkIndex, total: totalChunks });
                return;
              }

              // Final chunk — promote the staged file out of quarantine.
              app.debug(`Final chunk ${totalChunks}/${totalChunks} for ${filename}, assembling`);
              try {
                const saved = await promoteCharts(quarantineDir, [filename], uploadPath);
                await finalizeUploadedFiles(saved, targetFolder, basePath);
                res.json({
                  success: true,
                  message: `${saved.join(', ')} uploaded successfully`,
                  files: saved
                });
              } finally {
                cleanupQuarantineDir(quarantineDir);
              }
            } catch (error) {
              app.error(
                `Error finalizing chunked upload: ${error instanceof Error ? error.message : String(error)}`
              );
              res.status(500).json({ error: 'Error finalizing upload' });
            }
          })();
        });

        writeStream.on('error', (err: Error) => {
          app.error(`Error writing chunk for ${filename}: ${err.message}`);
          res.status(500).json({ error: 'Error writing chunk' });
        });
      } catch (error) {
        app.error(
          'Error in chunked upload: ' + (error instanceof Error ? error.message : String(error))
        );
        res.status(500).json({ error: 'Error in chunked upload' });
      }
    });

    // Chunked ZIP upload. A 6 GB archive sent as one request cannot finish
    // inside Node's 300 s `server.requestTimeout` on anything slower than
    // ~21 MB/s sustained — i.e. it works on wired gigabit and fails on
    // typical boat WiFi, which is exactly the case this plugin runs in.
    // Chunks keep each request short, so throughput stops mattering.
    //
    // The archive accumulates in a per-upload quarantine dir keyed by the
    // client-supplied upload id; only the final chunk triggers extraction
    // and promotion, so an interrupted upload leaves nothing in the chart
    // library and the startup sweep reclaims the partial archive.
    readwrite.put('/upload-zip-chunk', (req: Request, res: Response) => {
      try {
        const headerFields = {
          'x-upload-id': req.headers['x-upload-id'],
          'x-upload-filename': req.headers['x-upload-filename'],
          'x-chunk-index': req.headers['x-chunk-index'],
          'x-total-chunks': req.headers['x-total-chunks'],
          'x-target-folder': req.headers['x-target-folder']
        };
        const parsed = parseShape(UploadZipChunkHeaders, headerFields, res);
        if (!parsed) {
          return;
        }
        const uploadId = parsed['x-upload-id'];
        // The client percent-encodes the filename so non-Latin1 names
        // survive the header. It's used only for log lines and the success
        // message — never as a path — but decode defensively anyway.
        let archiveName: string;
        try {
          archiveName = path.basename(decodeURIComponent(parsed['x-upload-filename']));
        } catch {
          archiveName = path.basename(parsed['x-upload-filename']);
        }
        const chunkIndex = parsed['x-chunk-index'];
        const totalChunks = parsed['x-total-chunks'];

        // Folder names are percent-encoded by the client for the same reason
        // as the filename. Decoding must happen *before* the containment
        // check, so `isWithinBase` sees the path we'll actually write to —
        // and so a folder called `Küste` isn't created as `K%C3%BCste`.
        // A malformed sequence is rejected rather than silently used raw:
        // at this point it can only be a client bug or an attack.
        const rawTargetFolder = parsed['x-target-folder'] ?? '/';
        let targetFolder: string;
        try {
          targetFolder = decodeURIComponent(rawTargetFolder);
        } catch {
          res.status(400).json({ success: false, error: 'Malformed target folder' });
          return;
        }

        const basePath = props.chartPath || defaultChartsPath;
        const uploadPath =
          targetFolder && targetFolder !== '/' ? path.join(basePath, targetFolder) : basePath;

        if (!isWithinBase(uploadPath, basePath)) {
          res.status(403).json({ success: false, error: 'Access denied: Invalid upload path' });
          return;
        }

        // The upload id only ever names a quarantine directory, never a
        // path in the chart library. Keyed by id (not filename) so two
        // uploads of the same archive name can't append into each other.
        const quarantineDir = makeQuarantineDir(app.getDataDirPath(), `zipchunk-${uploadId}`);
        const stagedPath = path.join(quarantineDir, 'upload.zip');

        // The single-request route gets its ceiling from busboy's fileSize
        // limit; this one has to enforce the same bound itself, or an
        // authenticated client could append chunks until the data volume is
        // full. Measure what's already staged rather than trusting
        // Content-Length, which the client controls.
        let stagedBytes = 0;
        if (chunkIndex > 0) {
          try {
            stagedBytes = fs.statSync(stagedPath).size;
          } catch {
            // No staged archive for this id. Appending would create the file
            // and start writing at the wrong offset, producing a corrupt
            // archive that only fails later as "is it a valid ZIP file?".
            // Say what actually went wrong instead.
            cleanupQuarantineDir(quarantineDir);
            res.status(409).json({
              success: false,
              error: 'No upload in progress for this id. Restart the upload from the first chunk.'
            });
            return;
          }
        }
        if (stagedBytes >= MAX_ZIP_UPLOAD_BYTES) {
          cleanupQuarantineDir(quarantineDir);
          res.status(413).json({
            success: false,
            error: `ZIP exceeds the ${MAX_ZIP_UPLOAD_BYTES / (1024 * 1024 * 1024)} GB upload limit`
          });
          return;
        }

        const writeStream = fs.createWriteStream(stagedPath, {
          flags: chunkIndex === 0 ? 'w' : 'a'
        });

        // Abort mid-chunk if this request would carry the staged archive past
        // the ceiling, so an oversize upload is stopped as it streams rather
        // than after it has already landed on disk.
        let overLimit = false;
        let received = 0;
        req.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (!overLimit && stagedBytes + received > MAX_ZIP_UPLOAD_BYTES) {
            overLimit = true;
            req.unpipe(writeStream);
            writeStream.destroy();
            cleanupQuarantineDir(quarantineDir);
            if (!res.headersSent) {
              res.status(413).json({
                success: false,
                error: `ZIP exceeds the ${MAX_ZIP_UPLOAD_BYTES / (1024 * 1024 * 1024)} GB upload limit`
              });
            }
          }
        });

        // An abandoned chunked upload would otherwise keep its partial
        // archive until the next server start, since makeQuarantineDir
        // registers the dir as active and the sweep skips live entries.
        req.on('aborted', () => {
          app.debug(`ZIP chunk upload aborted for ${archiveName}`);
          writeStream.destroy();
          cleanupQuarantineDir(quarantineDir);
        });

        req.pipe(writeStream);

        writeStream.on('finish', () => {
          void (async () => {
            try {
              if (overLimit) {
                return;
              }
              if (chunkIndex + 1 < totalChunks) {
                app.debug(`ZIP chunk ${chunkIndex + 1}/${totalChunks} for ${archiveName}`);
                res.json({ received: chunkIndex, total: totalChunks });
                return;
              }

              app.debug(`Final ZIP chunk for ${archiveName}, extracting`);
              try {
                const convertible = await extractAndPromoteZip(
                  stagedPath,
                  quarantineDir,
                  archiveName,
                  targetFolder,
                  uploadPath,
                  basePath,
                  res
                );
                if (convertible) {
                  convertStagedUpload(stagedPath, archiveName, convertible, uploadPath, res);
                }
              } finally {
                cleanupQuarantineDir(quarantineDir);
              }
            } catch (error) {
              app.error(
                `Error finalizing chunked ZIP upload: ${error instanceof Error ? error.message : String(error)}`
              );
              if (!res.headersSent) {
                if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
                  res.status(507).json({
                    success: false,
                    error: 'Not enough free disk space to complete this upload.'
                  });
                } else {
                  res.status(500).json({ success: false, error: 'Error finalizing upload' });
                }
              }
            }
          })();
        });

        writeStream.on('error', (err: Error) => {
          // Destroying the stream on an over-limit abort lands here too; that
          // path has already answered the request.
          if (overLimit) {
            return;
          }
          app.error(`Error writing ZIP chunk for ${archiveName}: ${err.message}`);
          cleanupQuarantineDir(quarantineDir);
          if (!res.headersSent) {
            const code = (err as NodeJS.ErrnoException).code;
            res.status(code === 'ENOSPC' ? 507 : 500).json({
              success: false,
              error:
                code === 'ENOSPC'
                  ? 'Not enough free disk space to receive this archive.'
                  : 'Error writing chunk'
            });
          }
        });
      } catch (error) {
        app.error(
          'Error in chunked ZIP upload: ' + (error instanceof Error ? error.message : String(error))
        );
        res.status(500).json({ success: false, error: 'Error in chunked ZIP upload' });
      }
    });

    // ---- Chart Catalog API routes ----

    // External rescan trigger for chart producers and tooling: rescans
    // the charts directory and re-registers the resource providers, so a
    // .mbtiles written after startup (no file watcher exists) becomes
    // visible to clients. The in-process `__signalk_chartsProviderRefresh`
    // global does the same without an HTTP round-trip for peer plugins.
    readwrite.post('/refresh', async (_req: Request, res: Response) => {
      // refreshChartProviders never rejects; false means the scan failed
      // (details already logged) and must surface as 500, not as a
      // success response with a stale chart count.
      if (!(await refreshChartProviders())) {
        res.status(500).json({ error: 'Chart refresh failed' });
        return;
      }
      res.json({
        status: 'ok',
        charts: Object.keys(chartProviders).length
      });
    });

    // The boat's position, for the Chart Catalog's "Near me" filter.
    const vesselPosition = () => readVesselPosition(app.getSelfPath('navigation.position'));

    // Polled by the Chart Catalog so "Near me" follows a GPS fix that
    // arrives (or is lost) after the tab opened, without reloading the
    // whole catalog.
    readonly.get('/vessel-position', (_req: Request, res: Response) => {
      res.json({ position: vesselPosition() });
    });

    const catalogRegistryResponse = async () => {
      let added = onlineAddedCache;
      if (!added) {
        const generation = onlineAddedGeneration;
        // Keyed by ids read from chart files, which may be anything
        // ("constructor", "__proto__"), so no inherited keys.
        const scanned = Object.create(null) as Record<string, string[]>;
        for (const ref of await findOnlineChartFiles(props.chartPath || defaultChartsPath)) {
          (scanned[ref.catalogId] ??= []).push(ref.relativePath);
        }
        if (generation === onlineAddedGeneration) {
          onlineAddedCache = scanned;
        }
        added = scanned;
      }
      return {
        registry: getCatalogRegistry(),
        installed: getInstalledCatalogCharts(),
        converting: getConvertingCharts(),
        catalogStatus: getCatalogStatus(),
        sources: getCatalogSources(),
        online: getOnlineCatalogCharts().map((chart) => ({
          ...chart,
          keptOffline: offlineTileSource(chart) !== null
        })),
        onlineAdded: added,
        position: vesselPosition()
      };
    };

    readonly.get('/catalog-registry', (_req: Request, res: Response) => {
      void (async () => {
        try {
          // On a first run there is no cached catalog yet, and the UI does
          // not re-poll, so wait for the startup download (bounded by its
          // timeout) rather than showing an empty tab.
          if (hasCatalog()) {
            if (internet?.mayRunBackground() ?? true) {
              refreshCatalogIfStale();
            }
          } else {
            await refreshCatalog();
          }
          res.json(await catalogRegistryResponse());
        } catch (error) {
          console.error('Error fetching catalog registry:', error);
          res.status(500).json({ error: 'Failed to fetch catalog registry' });
        }
      })();
    });

    // Re-download the merged chart catalog (the Refresh button). Awaited so
    // the response reflects the attempt; refreshCatalog never rejects, and
    // catalogStatus carries the reason when it fails.
    readwrite.post('/catalog-registry/refresh', (_req: Request, res: Response) => {
      void (async () => {
        try {
          await refreshCatalog();
          res.json(await catalogRegistryResponse());
        } catch (error) {
          console.error('Error building catalog refresh response:', error);
          res.status(500).json({ error: 'Failed to build catalog refresh response' });
        }
      })();
    });

    // Add an online chart from the catalog: write its .onlinechart.json into
    // the chosen folder, where My Charts and chart serving pick it up.
    readwrite.post('/online-charts', (req: Request, res: Response) => {
      const body = parseBody(AddOnlineChartBody, req, res);
      if (!body) {
        return;
      }
      void (async () => {
        try {
          const entry = resolveOnlineChart(body.catalogId);
          if (!entry) {
            res.status(404).json({ success: false, error: 'Unknown online chart' });
            return;
          }
          const dir = onlineChartDir(body.folder, res);
          if (!dir) {
            return;
          }
          res.json({
            success: true,
            relativePath: await addOnlineChartFile(dir, entry.id, entry.name)
          });
        } catch (error) {
          console.error('Error adding online chart:', error);
          res.status(500).json({ success: false, error: 'Failed to add online chart' });
        }
      })();
    });

    /** The chart-folder directory to add an online chart to; null after refusing. */
    const onlineChartDir = (folder: string, res: Response): string | null => {
      const basePath = props.chartPath || defaultChartsPath;
      const dir = folder === '/' ? basePath : path.join(basePath, folder);
      // Hidden folders are skipped by every scan, so a chart written
      // there would never appear.
      const hidden = folder.split(/[\\/]/).some((seg) => seg.startsWith('.'));
      if (!isWithinBase(dir, basePath) || hidden) {
        res.status(403).json({ success: false, error: 'Access denied: Invalid path' });
        return null;
      }
      return dir;
    };

    /** Write an online chart file, start serving it, and return its chart-folder path. */
    const addOnlineChartFile = async (
      dir: string,
      catalogId: string,
      name: string,
      custom?: CustomOnlineChart,
      mask?: ChartMask,
      defaultOpacity?: number
    ): Promise<string> => {
      const basePath = props.chartPath || defaultChartsPath;
      const takenIds = await collectChartIds(basePath);
      const filename = writeOnlineChartFile(
        dir,
        catalogId,
        name,
        takenIds,
        custom,
        mask,
        defaultOpacity
      );
      await refreshChartProviders();
      const chartId = chartIdFromFilename(filename);
      if (chartProviders[chartId]) {
        emitChartDelta(chartId, sanitizeProvider(chartProviders[chartId], 2));
      }
      return path.relative(basePath, path.join(dir, filename));
    };

    // Add an online chart by URL, for a service the catalog does not list.
    readwrite.post('/online-charts/custom', (req: Request, res: Response) => {
      const body = parseBody(AddCustomOnlineChartBody, req, res);
      if (!body) {
        return;
      }
      const problem = customOnlineChartProblem(body.chart);
      if (problem) {
        res.status(400).json({ success: false, error: problem });
        return;
      }
      void (async () => {
        try {
          const dir = onlineChartDir(body.folder, res);
          if (!dir) {
            return;
          }
          const name = body.name.trim();
          if (name === '') {
            res.status(400).json({ success: false, error: 'Please enter a chart name' });
            return;
          }
          const relativePath = await addOnlineChartFile(
            dir,
            customChartId(body.chart),
            name,
            body.chart
          );
          res.json({ success: true, relativePath });
        } catch (error) {
          console.error('Error adding online chart by URL:', error);
          res.status(500).json({ success: false, error: 'Failed to add online chart' });
        }
      })();
    });

    // The chart files, anywhere in the library, that are the `mask` version
    // of the chart with this catalog id.
    const maskedVersionFiles = async (catalogId: string, mask: ChartMask): Promise<string[]> => {
      const basePath = props.chartPath || defaultChartsPath;
      return (await findOnlineChartFiles(basePath))
        .filter((f) => f.catalogId === catalogId && f.mask === mask)
        .map((f) => f.relativePath);
    };

    // Add or remove a masked version of a kept online chart: its own
    // chart file beside the chart's, sharing its kept tiles. It is served once
    // the land index is built, which this never starts: the user agrees to
    // that download separately (POST /land-index/download).
    router.post('/online-charts/masked-version', (req: Request, res: Response) => {
      const body = parseBody(MaskedVersionBody, req, res);
      if (!body) {
        return;
      }
      void (async () => {
        try {
          const basePath = props.chartPath || defaultChartsPath;
          const fullPath = path.join(basePath, body.chartPath);
          if (!isWithinBase(fullPath, basePath) || !isOnlineChartFile(fullPath)) {
            res.status(403).json({ success: false, error: 'Access denied: Invalid path' });
            return;
          }
          const file = readOnlineChartFile(fullPath);
          const entry = file ? onlineChartEntry(file, resolveOnlineChart) : undefined;
          if (!file || !entry || !isMaskable(file, entry)) {
            res.status(400).json({
              success: false,
              error: 'Only an online chart whose tiles are kept can have masked versions'
            });
            return;
          }
          const existing = await maskedVersionFiles(file.catalogId, body.mask);
          if (
            body.enabled &&
            existing.length === 0 &&
            body.mask === 'land-only' &&
            !body.acknowledged
          ) {
            res.status(400).json({
              success: false,
              error: 'A Land only version is added only once its warning is acknowledged'
            });
            return;
          }
          if (body.enabled) {
            const relativePath =
              existing[0] ??
              (await addOnlineChartFile(
                path.dirname(fullPath),
                file.catalogId,
                `${file.name} (${MASK_LABELS[body.mask]})`,
                file.custom,
                body.mask,
                // A Water only version starts where its chart does; Land only
                // starts at its own default, so the charts beneath show through.
                body.mask === 'water-only' ? file.defaultOpacity : undefined
              ));
            res.json({ success: true, relativePath });
            return;
          }
          for (const relativePath of existing) {
            await fs.promises.rm(path.join(basePath, relativePath), { force: true });
          }
          await cancelUnneededLandIndex(basePath);
          await refreshChartProviders();
          for (const relativePath of existing) {
            emitChartDelta(chartIdFromFilename(path.basename(relativePath)), null);
          }
          res.json({ success: true, removed: existing });
        } catch (error) {
          console.error('Error changing a masked chart version:', error);
          res.status(500).json({ success: false, error: 'Failed to change the masked version' });
        }
      })();
    });

    // The shoreline data masked versions need: its state, and what the
    // one-time download takes, for the confirmation before it starts.
    readonly.get('/land-index', (_req: Request, res: Response) => {
      void (async () => {
        try {
          const basePath = props.chartPath || defaultChartsPath;
          const maskedVersions = (await findOnlineChartFiles(basePath)).filter(
            (f) => f.mask !== undefined
          ).length;
          res.json({
            ...landIndexState(),
            maskedVersions,
            approxDownloadBytes: APPROX_DOWNLOAD_BYTES,
            approxDiskBytes: APPROX_INDEX_BYTES,
            sources: LAND_SOURCES.map((s) => s.url)
          });
        } catch (error) {
          console.error('Error reading the shoreline data state:', error);
          res.status(500).json({ error: 'Failed to read the shoreline data state' });
        }
      })();
    });

    // Start the one-time download, once the user has agreed to it.
    readwrite.post('/land-index/download', (_req: Request, res: Response) => {
      void (async () => {
        try {
          await requestLandIndex();
          res.status(202).json(landIndexState());
        } catch (error) {
          console.error('Error starting the shoreline data download:', error);
          res.status(500).json({ error: 'Failed to start the download' });
        }
      })();
    });

    // Cancel the download, or delete the built shoreline data once no masked
    // version uses it.
    router.delete('/land-index', (_req: Request, res: Response) => {
      void (async () => {
        try {
          const basePath = props.chartPath || defaultChartsPath;
          const inUse = (await findOnlineChartFiles(basePath)).some((f) => f.mask !== undefined);
          if (inUse && landIndexState().status === 'ready') {
            res.status(409).json({ error: 'Masked chart versions still use the shoreline data' });
            return;
          }
          await deleteLandIndex();
          res.json(landIndexState());
        } catch (error) {
          console.error('Error deleting the shoreline data:', error);
          res.status(500).json({ error: 'Failed to delete the shoreline data' });
        }
      })();
    });

    // Area downloads for charts kept offline. A chart is addressed by its
    // served id; its tiles are kept per catalog entry.
    const offlineChart = (
      chartId: string,
      res: Response
    ): {
      catalogId: string;
      source: OnlineTileSource;
      name: string;
      description: string;
      exportTerms: ExportTerms | undefined;
      areaDownload: boolean;
      limits: AreaDownloadLimits;
      minzoom: number | undefined;
      maxzoom: number | undefined;
    } | null => {
      const provider = Object.hasOwn(chartProviders, chartId) ? chartProviders[chartId] : undefined;
      if (!provider?._offlineSource || !provider._catalogId || !provider._keepTiles) {
        res.status(404).json({ success: false, error: 'Not a chart kept offline' });
        return null;
      }
      return {
        catalogId: provider._catalogId,
        source: provider._offlineSource,
        name: provider.name,
        description: provider.description,
        exportTerms: provider._exportTerms,
        areaDownload: provider._areaDownload !== false,
        limits: provider._areaDownloadLimits ?? {},
        minzoom: provider.minzoom,
        maxzoom: provider.maxzoom
      };
    };

    /**
     * The area and zoom levels a client asks for, or null once the response
     * says what is wrong with them. Levels the chart does not have would only
     * fail, and enough of them in a row end a download.
     */
    function requestedArea(
      { bbox, polygon, ...wanted }: Static<typeof AreaDownloadBody>,
      chart: { minzoom: number | undefined; maxzoom: number | undefined },
      res: Response
    ): { bbox: AreaBbox; polygon?: AreaRing; minzoom: number; maxzoom: number } | null {
      const refuse = (error: string): null => {
        res.status(400).json({ success: false, error });
        return null;
      };
      const zooms = {
        minzoom: Math.max(wanted.minzoom, chart.minzoom ?? 0),
        maxzoom: Math.min(wanted.maxzoom, chart.maxzoom ?? wanted.maxzoom)
      };
      if (zooms.minzoom > zooms.maxzoom) {
        return refuse('The chart has no tiles at these zoom levels');
      }
      if ((bbox === undefined) === (polygon === undefined)) {
        return refuse('Send either bbox or polygon');
      }
      if (polygon) {
        const ring = normalizeRing(polygon);
        const problem = ringProblem(ring);
        return problem === null
          ? { bbox: ringBbox(ring), polygon: ring, ...zooms }
          : refuse(problem);
      }
      return bbox && bbox[1] < bbox[3]
        ? { bbox, ...zooms }
        : refuse('The area must be south of its north edge');
    }

    // How many tiles a drawn area touches: the dialog asks as the shape
    // changes, so it shows what the download will count.
    readwrite.post('/online-charts/:chartId/area-tiles', (req: Request, res: Response) => {
      const body = parseBody(AreaDownloadBody, req, res);
      const chart = body && offlineChart(String(req.params.chartId), res);
      const area = chart && requestedArea(body, chart, res);
      if (!area) {
        return;
      }
      const maxTiles = Math.min(MAX_AREA_TILES, chart.limits.maxTiles ?? MAX_AREA_TILES);
      const tiles = countAreaTiles(area.polygon ?? area.bbox, area.minzoom, area.maxzoom, maxTiles);
      res.json({ tiles: tiles > maxTiles ? null : tiles });
    });

    readwrite.post('/online-charts/:chartId/area-download', (req: Request, res: Response) => {
      const body = parseBody(AreaDownloadBody, req, res);
      if (!body) {
        return;
      }
      const chart = offlineChart(String(req.params.chartId), res);
      if (!chart) {
        return;
      }
      if (!chart.areaDownload) {
        res.status(403).json({
          success: false,
          error:
            "This chart's provider does not allow downloading areas in advance; the tiles you view are still kept"
        });
        return;
      }
      if (!areaDownloader) {
        res.status(503).json({ success: false, error: 'The plugin is not running' });
        return;
      }
      const area = requestedArea(body, chart, res);
      if (!area) {
        return;
      }
      try {
        const job = areaDownloader.start({
          chartId: String(req.params.chartId),
          catalogId: chart.catalogId,
          source: chart.source,
          ...area,
          limits: chart.limits
        });
        res.status(202).json({ success: true, job });
      } catch (err) {
        if (err instanceof AreaDownloadError) {
          res.status(err.status).json({ success: false, error: err.message });
          return;
        }
        throw err;
      }
    });

    // Not under /online-charts/, where a job id could be taken for a chart id.
    readonly.get('/online-area-downloads', (_req: Request, res: Response) => {
      res.json({ jobs: areaDownloader?.list() ?? [] });
    });

    readwrite.delete('/online-area-downloads/:jobId', (req: Request, res: Response) => {
      if (!areaDownloader?.cancel(String(req.params.jobId))) {
        res.status(404).json({ success: false, error: 'No such download running' });
        return;
      }
      res.json({ success: true });
    });

    readonly.get('/online-charts/:chartId/offline', (req: Request, res: Response) => {
      const chart = offlineChart(String(req.params.chartId), res);
      if (!chart) {
        return;
      }
      res.json({
        ...(onlineTileStore?.stats(chart.catalogId) ?? { tiles: 0, bytes: 0 }),
        exportable: chart.exportTerms !== undefined
      });
    });

    // An area of the kept tiles as an MBTiles file: asked for here, then
    // followed and fetched under /online-exports/. Only those who may start one may
    // follow or fetch it: fetching it once deletes it.
    readwrite.post('/online-charts/:chartId/export', (req: Request, res: Response) => {
      const body = parseBody(AreaExportBody, req, res);
      if (!body) {
        return;
      }
      const chart = offlineChart(String(req.params.chartId), res);
      if (!chart) {
        return;
      }
      if (!chart.exportTerms) {
        res.status(403).json({
          success: false,
          error: "This chart's tiles are kept for use on this server only; they cannot be exported"
        });
        return;
      }
      if (!areaExporter) {
        res.status(503).json({ success: false, error: 'The plugin is not running' });
        return;
      }
      if (body.bbox[1] >= body.bbox[3] || body.minzoom > body.maxzoom) {
        res.status(400).json({ success: false, error: 'The area or its zoom levels are reversed' });
        return;
      }
      try {
        const job = areaExporter.start({
          catalogId: chart.catalogId,
          name: chart.name,
          description: chart.description,
          terms: chart.exportTerms,
          bbox: body.bbox,
          minzoom: body.minzoom,
          maxzoom: body.maxzoom
        });
        res.status(202).json({ success: true, job });
      } catch (err) {
        if (err instanceof AreaExportError) {
          res.status(err.status).json({ success: false, error: err.message });
          return;
        }
        throw err;
      }
    });

    readwrite.get('/online-exports/:exportId', (req: Request, res: Response) => {
      const job = areaExporter?.get(String(req.params.exportId));
      if (!job) {
        res.status(404).json({ success: false, error: 'This export is gone; start it again' });
        return;
      }
      res.json({ job });
    });

    readwrite.get('/online-exports/:exportId/file', (req: Request, res: Response) => {
      const exporter = areaExporter;
      const id = String(req.params.exportId);
      const file = exporter?.file(id);
      const job = exporter?.get(id);
      if (!exporter || !file || !job) {
        res.status(404).send('This export is gone; start it again');
        return;
      }
      // See /chart-file: the data dir sits under a dotfile folder too.
      const transferEnded = exporter.transferStarted(id);
      res.download(file, job.fileName, { dotfiles: 'allow' }, (err?: Error) => {
        transferEnded();
        if (err) {
          if (res.headersSent) {
            res.destroy();
          } else {
            res.status(404).send('This export is gone; start it again');
          }
          return;
        }
        // Only the whole file ends an export: a part may not be the last, and a 304 sends nothing.
        if (req.method === 'GET' && res.statusCode === 200) {
          exporter.finished(id);
        }
      });
    });

    // Only for those who may download: the free space says something about the server.
    readwrite.get('/online-charts/:chartId/offline/space', (req: Request, res: Response) => {
      const chart = offlineChart(String(req.params.chartId), res);
      if (!chart) {
        return;
      }
      const stats = onlineTileStore?.stats(chart.catalogId) ?? { tiles: 0, bytes: 0 };
      const free = freeDiskBytes(pluginDataDir);
      const reserve = areaReserveBytes(diskSizeBytes(pluginDataDir));
      res.json({
        tileBytes: expectedTileBytes(stats),
        // What a download may fill; null when the free space cannot be told.
        usableBytes: free === null ? null : Math.max(0, free - reserve)
      });
    });

    // Which tiles of ?zoom= are kept within ?bbox=west,south,east,north.
    readonly.get('/online-charts/:chartId/offline/coverage', (req: Request, res: Response) => {
      const raw = typeof req.query.bbox === 'string' ? req.query.bbox.split(',') : [];
      const bbox = raw.map((part) => (part.trim() === '' ? NaN : Number(part)));
      const zoom = typeof req.query.zoom === 'string' ? Number(req.query.zoom) : NaN;
      if (!validBbox(bbox) || !Number.isInteger(zoom) || zoom < 0 || zoom > 24) {
        res.status(400).json({
          success: false,
          error: 'bbox must be west,south,east,north in degrees and zoom a level from 0 to 24'
        });
        return;
      }
      const chart = offlineChart(String(req.params.chartId), res);
      if (!chart) {
        return;
      }
      res.json(
        onlineTileStore
          ? keptCoverage(onlineTileStore, chart.catalogId, bbox, zoom)
          : { zoom, cellZoom: zoom, cells: [] }
      );
    });

    router.delete('/online-charts/:chartId/offline', (req: Request, res: Response) => {
      const chart = offlineChart(String(req.params.chartId), res);
      if (!chart) {
        return;
      }
      const running = areaDownloader
        ?.list()
        .some((j) => j.catalogId === chart.catalogId && j.status === 'running');
      if (running) {
        res.status(409).json({ success: false, error: 'Stop the area download first' });
        return;
      }
      if (areaExporter?.isBuilding(chart.catalogId)) {
        res.status(409).json({ success: false, error: 'Wait for the export to be prepared first' });
        return;
      }
      onlineTileProxy?.forget(chart.catalogId);
      res.json({ success: true });
    });

    readonly.get('/catalog-s57-status', (_req: Request, res: Response) => {
      // The built-in GDAL (WebAssembly) converts unless the plugin is set to
      // the container toolchain, which then needs a signalk-container
      // runtime. `containerRuntime*` report the runtime itself.
      // `podmanAvailable` keeps meaning "conversion available" for UIs that
      // disabled conversion on it.
      const rt = getContainerManager()?.getRuntime() ?? null;
      const preference = getConversionEnginePreference();
      const version = rt ? `${rt.runtime} version ${rt.version}` : null;
      res.json({
        conversionAvailable: preference !== 'container' || rt !== null,
        conversionEngine: preference,
        conversionEnginePreference: preference,
        converter: describeBackend(preference),
        wasmConverter: gdalBuildId(),
        containerRuntimeAvailable: rt !== null,
        containerRuntimeVersion: version,
        containerRuntimeEngine: rt?.runtime ?? null,
        containerRuntimeSocketPath: null,
        podmanAvailable: preference !== 'container' || rt !== null,
        podmanVersion: version,
        conversions: progressWithoutLogs({ ...getAllS57Progress(), ...getAllRncProgress() })
      });
    });

    readwrite.get('/catalog-s57-log/:chartNumber', (req: Request, res: Response) => {
      const progress =
        getS57Progress((req.params as Record<string, string>).chartNumber) ||
        getRncProgress((req.params as Record<string, string>).chartNumber);
      if (!progress) {
        res.json({ log: [], status: null });
        return;
      }
      const tail = resolveLogTail(req.query.tail, MAX_CONVERSION_LOG_LINES);
      const log = progress.log || [];
      res.json({
        log: log.slice(-tail),
        status: progress.status,
        message: progress.message
      });
    });

    readonly.get('/catalog-updates', (_req: Request, res: Response) => {
      try {
        const updates = checkForUpdates();
        res.json(updates);
      } catch (error) {
        console.error('Error checking catalog updates:', error);
        res.status(500).json({ error: 'Failed to check for updates' });
      }
    });

    readonly.get('/catalog/:catalogFile', (req: Request, res: Response) => {
      try {
        const catalogFile = (req.params as Record<string, string>).catalogFile;
        const data = getCatalogData(catalogFile);
        if (!data) {
          res.status(404).json({ error: 'Catalog not found or unavailable' });
          return;
        }

        const installed = getInstalledCatalogCharts();
        const registryEntry = getCatalogRegistry().find((r) => r.file === catalogFile);
        const catalogCategory = registryEntry ? registryEntry.category : '';
        const augmentedCharts = data.charts.map((chart) => ({
          ...chart,
          urlClassification: classifyUrl(chart.zipfile_location, catalogCategory),
          installed:
            !!installed[chart.number] &&
            installed[chart.number].zipfile_location === chart.zipfile_location,
          installedDate:
            installed[chart.number] &&
            installed[chart.number].zipfile_location === chart.zipfile_location
              ? installed[chart.number].zipfile_datetime_iso8601
              : null
        }));

        res.json({
          ...data,
          charts: augmentedCharts
        });
      } catch (error) {
        console.error('Error fetching catalog:', error);
        res.status(500).json({ error: 'Failed to fetch catalog' });
      }
    });

    // Move a conversion's charts from its quarantine into the chart folder,
    // enable them, and announce them to chart plotters. Returns the names
    // they were saved under (see promoteCharts).
    const installConvertedCharts = async (
      quarantineDir: string,
      files: string[],
      chartPath: string,
      targetDir: string = chartPath
    ): Promise<string[]> => {
      const saved = await promoteCharts(quarantineDir, files, targetDir);
      for (const file of saved) {
        setChartEnabled(path.relative(chartPath, path.join(targetDir, file)), true);
      }
      await refreshChartProviders();
      for (const file of saved) {
        const chartId = file.replace(/\.mbtiles$/, '');
        if (chartProviders[chartId]) {
          emitChartDelta(chartId, sanitizeProvider(chartProviders[chartId], 2));
        }
      }
      return saved;
    };

    // Upload and local-folder conversions, by chart number, so the Convert
    // tab can cancel one. A conversion leaves the map once it starts
    // installing its charts: installing is not undone.
    const conversionAborts = new Map<string, AbortController>();

    // Cancel a running upload or local-folder conversion: its container job
    // is killed (signalk-container >= 1.16.0) or its worker processes are
    // killed, and nothing is installed.
    // A cancellation can land after the converter reported success, so it
    // replaces whatever result the converter left.
    const markCancelled = (chartNumber: string, isS57: boolean): void => {
      (isS57 ? setS57Failed : setRncFailed)(chartNumber, CONVERSION_ABORTED_MESSAGE);
    };

    readwrite.post('/convert-cancel/:chartNumber', (req: Request, res: Response) => {
      const { chartNumber } = req.params as Record<string, string>;
      const controller = conversionAborts.get(chartNumber);
      if (!controller) {
        res.json({ success: true, message: 'Nothing running' });
        return;
      }
      controller.abort();
      res.json({ success: true, message: 'Cancellation requested' });
    });

    // Convert an uploaded ZIP of S-57 cells or BSB charts into `targetDir`,
    // answering the request once the conversion has started or been refused.
    // `tmpDir` holds the upload and is removed when the conversion ends.
    const convertUploadedZip = async (
      zipPath: string,
      tmpDir: string,
      archiveName: string,
      convType: 's57' | 'rnc',
      minzoom: number,
      maxzoom: number,
      targetDir: string,
      res: Response
    ): Promise<void> => {
      const chartPath = props.chartPath || defaultChartsPath;
      const chartNumber = path
        .basename(archiveName)
        .replace(/\.zip$/i, '')
        .replace(/[^a-zA-Z0-9_-]/g, '_');
      // The converting state is keyed by chart number: a second conversion
      // of one would share the first's slot.
      if (isConversionNameInUse(chartNumber)) {
        cleanupDir(tmpDir);
        res.status(409).json({
          success: false,
          error: `${archiveName} is already being converted. Please wait for it to finish.`
        });
        return;
      }
      const budgetMax = getCpuBudget().maxConcurrentConversions;
      if (getConversionSlotsInUse() >= budgetMax) {
        cleanupDir(tmpDir);
        res.status(429).json({
          success: false,
          error: `Too many conversions running (max ${budgetMax}). Please wait for a conversion to finish.`
        });
        return;
      }

      // Order matters: defer the success response until
      // makeQuarantineDir has actually returned. A permission /
      // disk error there used to surface AFTER the client had
      // already been told the conversion was running, leaving
      // the UI stuck waiting for status it would never get.
      let quarantineDir: string;
      try {
        quarantineDir = makeUniqueQuarantineDir(app.getDataDirPath(), chartNumber);
      } catch (err) {
        cleanupDir(tmpDir);
        res.status(500).json({
          success: false,
          error: `Failed to prepare conversion workspace: ${
            err instanceof Error ? err.message : String(err)
          }`
        });
        return;
      }
      setConvertingState(chartNumber, true);
      const controller = new AbortController();
      conversionAborts.set(chartNumber, controller);
      res.json({ success: true, chartNumber, message: 'Conversion started' });
      const keeper = cellKeeper('upload', undefined, path.relative(chartPath, targetDir));

      try {
        if (convType === 's57') {
          const result = await processS57Zip(
            zipPath,
            quarantineDir,
            chartNumber,
            (status, message) => {
              app.debug(`Convert [${chartNumber}] ${status}: ${message}`);
            },
            {
              minzoom,
              maxzoom,
              signal: controller.signal,
              keepCells: keeper.keepCells
            }
          );

          controller.signal.throwIfAborted();
          conversionAborts.delete(chartNumber);
          const [saved] = await installConvertedCharts(
            quarantineDir,
            [result.mbtilesFile],
            chartPath,
            targetDir
          );
          await keeper.commit(saved);
          app.debug(`Convert complete: ${chartNumber} → ${result.mbtilesFile}`);
        } else if (convType === 'rnc') {
          const result = await processRncZip(
            zipPath,
            quarantineDir,
            chartNumber,
            (status, message) => {
              app.debug(`Convert [${chartNumber}] ${status}: ${message}`);
            },
            { signal: controller.signal }
          );

          controller.signal.throwIfAborted();
          conversionAborts.delete(chartNumber);
          await installConvertedCharts(quarantineDir, result.mbtilesFiles, chartPath, targetDir);
          app.debug(`Convert complete: ${chartNumber} → ${result.mbtilesFiles.join(', ')}`);
        }
      } catch (error) {
        if (controller.signal.aborted) {
          markCancelled(chartNumber, convType === 's57');
          app.debug(`Convert cancelled: ${chartNumber}`);
        } else {
          // Installing can fail after the converter reported success.
          const message = error instanceof Error ? error.message : String(error);
          (convType === 's57' ? setS57Failed : setRncFailed)(chartNumber, message);
          app.error(`Convert failed for ${chartNumber}: ${message}`);
        }
      } finally {
        keeper.discard();
        conversionAborts.delete(chartNumber);
        setConvertingState(chartNumber, false);
        cleanupQuarantineDir(quarantineDir);
        cleanupDir(tmpDir);
      }
    };

    // Two uploads in the same millisecond must not share a workspace. The
    // name keeps the form the startup sweep of leftover workspaces matches.
    const makeConvertUploadDir = (): string => {
      fs.mkdirSync(app.getDataDirPath(), { recursive: true });
      for (let n = Date.now(); ; n++) {
        const dir = path.join(app.getDataDirPath(), `convert-upload-${String(n)}`);
        try {
          fs.mkdirSync(dir);
          return dir;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
            throw err;
          }
        }
      }
    };

    // The zoom levels the Convert tab offers first (public/js/chart-convert.ts).
    const CONVERT_TAB_MINZOOM = 4;
    const CONVERT_TAB_MAXZOOM = 18;

    // A ZIP uploaded in My Charts that holds S-57 cells or BSB charts is
    // converted with the Convert tab's defaults. The archive leaves the
    // upload's quarantine, which its route removes once this returns.
    const convertStagedUpload = (
      stagedZipPath: string,
      archiveName: string,
      kind: 's57' | 'rnc',
      targetDir: string,
      res: Response
    ): void => {
      const tmpDir = makeConvertUploadDir();
      const zipPath = path.join(tmpDir, 'upload.zip');
      try {
        fs.renameSync(stagedZipPath, zipPath);
      } catch (err) {
        cleanupDir(tmpDir);
        throw err;
      }
      void convertUploadedZip(
        zipPath,
        tmpDir,
        archiveName,
        kind,
        CONVERT_TAB_MINZOOM,
        CONVERT_TAB_MAXZOOM,
        targetDir,
        res
      );
    };

    readwrite.post('/convert-upload', (req: Request, res: Response) => {
      const bb = Busboy({ headers: req.headers, limits: { fileSize: 500 * 1024 * 1024 } });
      const chartPath = props.chartPath || defaultChartsPath;

      const tmpDir = makeConvertUploadDir();

      let uploadedFile: string | null = null;
      let uploadedFileName = '';
      const fields: Record<string, string> = {};

      bb.on('field', (name: string, value: string) => {
        fields[name] = value;
      });

      bb.on(
        'file',
        (_fieldname: string, file: NodeJS.ReadableStream, info: { filename: string }) => {
          const { filename } = info;
          if (!filename.endsWith('.zip')) {
            (file as NodeJS.ReadableStream & { resume(): void }).resume();
            return;
          }
          uploadedFileName = filename;
          uploadedFile = path.join(tmpDir, filename);
          const ws = fs.createWriteStream(uploadedFile);
          file.pipe(ws);
        }
      );

      bb.on('finish', () => {
        if (!uploadedFile || !fs.existsSync(uploadedFile)) {
          cleanupDir(tmpDir);
          res.status(400).json({ success: false, error: 'No ZIP file uploaded' });
          return;
        }

        const parsed = parseShape(ConvertUploadFields, fields, res);
        if (!parsed) {
          cleanupDir(tmpDir);
          return;
        }
        const convType = parsed.type;
        const minzoom = parsed.minzoom ?? 9;
        const maxzoom = parsed.maxzoom ?? 16;

        if (minzoom > maxzoom) {
          cleanupDir(tmpDir);
          res.status(400).json({ success: false, error: 'minzoom must be ≤ maxzoom' });
          return;
        }

        void convertUploadedZip(
          uploadedFile,
          tmpDir,
          uploadedFileName,
          convType,
          minzoom,
          maxzoom,
          chartPath,
          res
        );
      });

      req.pipe(bb);
    });

    // Convert charts already on the server's disk: a folder of S-57 cells or
    // BSB charts, loose or in ZIP files, or one ZIP. The source is only read;
    // its archives are extracted into a work folder in the data dir.
    readwrite.post('/convert-local', (req: Request, res: Response) => {
      const body = parseBody(ConvertLocalBody, req, res);
      if (!body) {
        return;
      }
      const minzoom = body.minzoom ?? 9;
      const maxzoom = body.maxzoom ?? 16;
      if (minzoom > maxzoom) {
        res.status(400).json({ success: false, error: 'minzoom must be ≤ maxzoom' });
        return;
      }
      const chartPath = props.chartPath || defaultChartsPath;
      const isS57 = body.type === 's57';

      void (async () => {
        let source;
        try {
          source = await inspectLocalChartSource(
            body.path,
            isS57 ? isS57Cell : isBsbChart,
            isS57 ? 'S-57 ENC cells (.000)' : 'BSB charts (.kap)',
            isS57 ? isS57Update : undefined
          );
        } catch (err) {
          if (err instanceof LocalSourceError) {
            res.status(400).json({ success: false, error: err.message });
          } else {
            res.status(500).json({
              success: false,
              error: `Failed to read ${body.path}: ${err instanceof Error ? err.message : String(err)}`
            });
          }
          return;
        }
        for (const unreadable of source.unreadableZips) {
          console.warn(`[charts-provider] Skipping unreadable ZIP file ${unreadable}`);
        }

        // Both checks come after the folder is read, with nothing awaited from
        // here to setConvertingState, so two requests cannot both pass them.
        // The converting state is keyed by name: a second conversion of a name,
        // running or still downloading, would share the first's slot, and the
        // first to end would free it.
        const chartNumber = source.name.replace(/[^a-zA-Z0-9_-]/g, '_');
        if (isConversionNameInUse(chartNumber)) {
          res.status(409).json({
            success: false,
            error: `${source.name} is already being converted. Please wait for it to finish.`
          });
          return;
        }
        const budgetMax = getCpuBudget().maxConcurrentConversions;
        if (getConversionSlotsInUse() >= budgetMax) {
          res.status(429).json({
            success: false,
            error: `Too many conversions running (max ${budgetMax}). Please wait for a conversion to finish.`
          });
          return;
        }

        let workDir = '';
        let quarantineDir: string;
        try {
          workDir = fs.mkdtempSync(path.join(app.getDataDirPath(), 'convert-local-'));
          // mkdtemp makes it owner-only; the helper container's user reads
          // the cells and charts staged in it.
          fs.chmodSync(workDir, 0o755);
          quarantineDir = makeUniqueQuarantineDir(app.getDataDirPath(), chartNumber);
        } catch (err) {
          if (workDir) {
            cleanupDir(workDir);
          }
          res.status(500).json({
            success: false,
            error: `Failed to prepare conversion workspace: ${
              err instanceof Error ? err.message : String(err)
            }`
          });
          return;
        }
        setConvertingState(chartNumber, true);
        const controller = new AbortController();
        conversionAborts.set(chartNumber, controller);
        res.json({
          success: true,
          chartNumber,
          looseFiles: source.looseFiles.length,
          zips: source.zips.length,
          unreadableZips: source.unreadableZips.length,
          message: 'Conversion started'
        });

        const onStatus = (status: string, message: string): void => {
          app.debug(`Convert [${chartNumber}] ${status}: ${message}`);
        };
        const keeper = cellKeeper('local', undefined, '');
        try {
          if (isS57) {
            const result = await processS57Local(
              source,
              workDir,
              quarantineDir,
              chartNumber,
              onStatus,
              {
                minzoom,
                maxzoom,
                signal: controller.signal,
                keepCells: keeper.keepCells
              }
            );
            controller.signal.throwIfAborted();
            conversionAborts.delete(chartNumber);
            const [saved] = await installConvertedCharts(
              quarantineDir,
              [result.mbtilesFile],
              chartPath
            );
            await keeper.commit(saved);
            app.debug(`Convert complete: ${chartNumber} → ${result.mbtilesFile}`);
          } else {
            const result = await processRncLocal(
              source,
              workDir,
              quarantineDir,
              chartNumber,
              onStatus,
              { signal: controller.signal }
            );
            controller.signal.throwIfAborted();
            conversionAborts.delete(chartNumber);
            await installConvertedCharts(quarantineDir, result.mbtilesFiles, chartPath);
            app.debug(`Convert complete: ${chartNumber} → ${result.mbtilesFiles.join(', ')}`);
          }
        } catch (error) {
          if (controller.signal.aborted) {
            markCancelled(chartNumber, isS57);
            app.debug(`Convert cancelled: ${chartNumber}`);
          } else {
            app.error(
              `Convert failed for ${chartNumber}: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        } finally {
          keeper.discard();
          conversionAborts.delete(chartNumber);
          setConvertingState(chartNumber, false);
          cleanupQuarantineDir(quarantineDir);
          cleanupDir(workDir);
        }
      })();
    });

    readwrite.post('/catalog/download', (req: Request, res: Response) => {
      const body = parseBody(CatalogDownloadBody, req, res);
      if (!body) {
        return;
      }
      // TypeBox bounds each field independently; cross-field invariants
      // (`minzoom <= maxzoom`) need a plain post-parse guard. A typo
      // here would silently produce empty tile sets after a long run.
      if (body.minzoom !== undefined && body.maxzoom !== undefined && body.minzoom > body.maxzoom) {
        res.status(400).json({ success: false, error: 'minzoom must be ≤ maxzoom' });
        return;
      }
      const { url, chartNumber, catalogFile, zipfileDatetime, targetFolder, minzoom, maxzoom } =
        body;

      // chartNumber reaches download-manager as the on-disk filename for
      // the direct-.mbtiles branch; guard it the same way as the locker
      // route so a crafted catalog entry can't escape the quarantine dir.
      const chartNumberCheck = validateChartName(chartNumber);
      if (!chartNumberCheck.valid) {
        res
          .status(400)
          .json({ success: false, error: `Invalid chart number: ${chartNumberCheck.reason}` });
        return;
      }

      const registryEntry = getCatalogRegistry().find((r) => r.file === catalogFile);
      const catalogCategory = registryEntry ? registryEntry.category : '';
      const classification = classifyUrl(url, catalogCategory);
      if (!classification.supported) {
        res.status(400).json({
          success: false,
          error: `Unsupported format: ${classification.label}`
        });
        return;
      }

      // Setup-failure cleanup state for the direct-.mbtiles branch: see
      // the download-chart-locker route. Once createJob has returned,
      // the job's listeners own the dir and the catch must leave it be.
      let stagedDir: string | null = null;
      let createdJobId: string | null = null;
      try {
        const chartPath = props.chartPath || defaultChartsPath;
        const targetDir =
          !targetFolder || targetFolder === '/' ? chartPath : path.join(chartPath, targetFolder);

        // Reject `targetFolder: '../etc'` etc. before mkdir/mkdirSync. The
        // schema's String pattern can't catch every traversal vector
        // (e.g. `valid/../escape`); the helper does the normalize-and-
        // startsWith check used by every other mutating route.
        if (!isWithinBase(targetDir, chartPath)) {
          res.status(403).json({ success: false, error: 'Access denied: Invalid target folder' });
          return;
        }

        if (!fs.existsSync(targetDir)) {
          fs.mkdirSync(targetDir, { recursive: true });
        }

        const needsConversion = ['s57-zip', 'rnc-zip', 'pilot-tar', 'shp-basemap'].includes(
          classification.format
        );

        // The converting state is keyed by chart number: a second conversion
        // of one would share the first's slot.
        if (needsConversion && isConversionNameInUse(chartNumber)) {
          res.status(409).json({
            success: false,
            error: `${chartNumber} is already being converted. Please wait for it to finish.`
          });
          return;
        }
        const budgetMax = getCpuBudget().maxConcurrentConversions;
        if (needsConversion && getConversionSlotsInUse() >= budgetMax) {
          res.status(429).json({
            success: false,
            error: `Too many conversions running (max ${budgetMax}). Please wait for a conversion to finish.`
          });
          return;
        }

        // Look up the chart's catalog title so the converter can write
        // the cleaned label into MBTiles metadata.name (and the full
        // original title into metadata.description). Manual uploads
        // don't go through this path so they keep the existing
        // 'S-57 <chartNumber>' default.
        const cachedCatalog = getCatalogData(catalogFile);
        const chartTitle = cachedCatalog?.charts.find((c) => c.number === chartNumber)?.title;

        if (classification.format === 's57-zip') {
          handleS57Download(
            res,
            app,
            url,
            chartNumber,
            catalogFile,
            zipfileDatetime,
            targetDir,
            chartPath,
            minzoom,
            maxzoom,
            chartTitle
          );
        } else if (classification.format === 'rnc-zip') {
          handleRncDownload(
            res,
            app,
            url,
            chartNumber,
            catalogFile,
            zipfileDatetime,
            targetDir,
            chartPath
          );
        } else if (classification.format === 'pilot-tar') {
          handlePilotDownload(
            res,
            app,
            url,
            chartNumber,
            catalogFile,
            zipfileDatetime,
            targetDir,
            chartPath
          );
        } else if (classification.format === 'shp-basemap') {
          handleShpBasemapDownload(
            res,
            app,
            url,
            chartNumber,
            catalogFile,
            zipfileDatetime,
            targetDir,
            chartPath
          );
        } else {
          // Direct .mbtiles download (or ZIP-of-.mbtiles): stage into a
          // per-job quarantine dir so a crash mid-download/extract never
          // leaves a half-built file in the live chart library, and so a
          // re-download of the same chartNumber can't share (and wipe)
          // a still-running job's dir. Promotion runs on job-completed;
          // failure / no-files paths drop the quarantine.
          const quarantineDir = makeUniqueQuarantineDir(app.getDataDirPath(), chartNumber);
          stagedDir = quarantineDir;
          const jobId = downloadManager.createJob(url, quarantineDir, chartNumber);
          createdJobId = jobId;

          const cleanupListener = (job: DownloadJob): void => {
            if (job.id !== jobId) {
              return;
            }
            void (async () => {
              try {
                if (!job.extractedFiles || job.extractedFiles.length === 0) {
                  rollbackInstall(chartNumber);
                  app.debug(`Removed catalog tracking for ${chartNumber}: no .mbtiles extracted`);
                  return;
                }
                if (job.status !== 'completed') {
                  // Failed downloads leak nothing into the live target;
                  // the quarantine wipe in `finally` handles cleanup.
                  rollbackInstall(chartNumber);
                  return;
                }
                let saved: string[];
                try {
                  saved = await promoteCharts(quarantineDir, job.extractedFiles, targetDir);
                } catch (promoteErr) {
                  app.error(
                    `Promotion failed for ${chartNumber}: ${
                      promoteErr instanceof Error ? promoteErr.message : String(promoteErr)
                    }`
                  );
                  rollbackInstall(chartNumber);
                  return;
                }
                // The global `job-completed` handler enables charts and
                // refreshes providers against `job.targetDir`, but with
                // quarantine that's the staging dir under
                // `<dataDir>/in-progress/`, not the live target. So
                // run the same enable + refresh + delta-emit cycle
                // ourselves now that the files are actually in place.
                const targetFolderRel = path.relative(chartPath, targetDir);
                for (const fileName of saved) {
                  const relativePath = targetFolderRel
                    ? path.join(targetFolderRel, fileName)
                    : fileName;
                  setChartEnabled(relativePath, true);
                  app.debug(`Enabled promoted chart: ${relativePath}`);
                }
                await refreshChartProviders();
                for (const fileName of saved) {
                  const chartId = chartIdFromFilename(fileName);
                  if (chartProviders[chartId]) {
                    const chartData = sanitizeProvider(chartProviders[chartId], 2);
                    emitChartDelta(chartId, chartData);
                    app.debug(`Delta emitted for promoted chart: ${chartId}`);
                  }
                }
                // Record the produced filename so the delete flow can
                // clear this install record by reverse-lookup. Same
                // pattern as the S-57 / RNC conversion completion paths.
                const firstFile = saved[0];
                if (firstFile) {
                  const relativePath = targetFolderRel
                    ? path.join(targetFolderRel, firstFile)
                    : firstFile;
                  setInstallFilename(chartNumber, relativePath);
                }
              } finally {
                cleanupQuarantineDir(quarantineDir);
                downloadManager.removeListener('job-failed', cleanupListener);
                downloadManager.removeListener('job-completed', cleanupListener);
              }
            })();
          };
          downloadManager.on('job-failed', cleanupListener);
          downloadManager.on('job-completed', cleanupListener);

          // Only after the listeners own the job/quarantine lifecycle:
          // if this throws, the catch below must NOT touch the dir (the
          // listeners will promote or clean it), and nothing before the
          // registration above can throw once createJob has returned.
          trackInstall(chartNumber, catalogFile, zipfileDatetime ?? '', url);

          app.debug(`Catalog download started: ${chartNumber} from ${catalogFile}, job: ${jobId}`);

          res.json({
            success: true,
            jobId,
            message: 'Download job created from catalog'
          });
        }
      } catch (error) {
        if (stagedDir !== null && createdJobId === null) {
          cleanupQuarantineDir(stagedDir);
        }
        console.error('Error creating catalog download job:', error);
        res.status(500).json({
          success: false,
          error:
            (error instanceof Error ? error.message : String(error)) ||
            'Failed to create download job'
        });
      }
    });

    // ---- Shared ENC store ----
    // The S-57 cells kept for other plugins (see utils/enc-store.ts), as
    // collections of cells: a chart set's, or a converted chart's. Peer
    // plugins in this server use `globalThis.__signalk_chartsProviderEnc`;
    // these routes serve the same to clients elsewhere, and to the UI.

    readonly.get('/enc-store', (_req: Request, res: Response) => {
      res.json({
        apiVersion: ENC_STORE_API_VERSION,
        root: encStoreRoot(),
        keepEncCells: props.keepEncCells === true,
        encAreaDownloads: props.encAreaDownloads === true,
        collections: listCollections()
      });
    });

    // The stored cells reaching an area: ?bbox=west,south,east,north.
    readonly.get('/enc-area', (req: Request, res: Response) => {
      const raw = typeof req.query.bbox === 'string' ? req.query.bbox.split(',') : [];
      const bbox = raw.map((part) => (part.trim() === '' ? NaN : Number(part)));
      if (!validBbox(bbox)) {
        res.status(400).json({ error: 'bbox must be west,south,east,north in degrees' });
        return;
      }
      res.json({ cells: storedCellsIn(bbox) });
    });

    readwrite.post('/enc-area', (req: Request, res: Response) => {
      const body = parseBody(EncAreaBody, req, res);
      if (!body) {
        return;
      }
      const result = requestArea(body.bbox, body.requester ?? 'a client');
      res.status(result.accepted ? 200 : 400).json(result);
    });

    readonly.get('/enc-store/:collection/state', (req: Request, res: Response) => {
      res.json(encCollectionState((req.params as Record<string, string>).collection));
    });

    readonly.get('/enc-store/:collection', (req: Request, res: Response) => {
      const collection = getCollection((req.params as Record<string, string>).collection);
      if (!collection) {
        res.status(404).json({ error: 'ENC collection not found' });
        return;
      }
      res.json(collection);
    });

    readonly.get('/enc-store/:collection/:cell/:file', (req: Request, res: Response) => {
      const { collection, cell, file } = req.params as Record<string, string>;
      const full = storedFilePath(collection, cell, file);
      if (full === null) {
        res.status(404).json({ error: 'ENC file not found' });
        return;
      }
      // The data dir is normally under ~/.signalk, which send() would
      // refuse as a dotfile; the path was checked above.
      res.sendFile(
        full,
        { dotfiles: 'allow', headers: { 'Content-Type': 'application/octet-stream' } },
        (err?: Error) => {
          if (err && !res.headersSent) {
            res.status(404).json({ error: 'ENC file not found' });
          }
        }
      );
    });

    // A chart set's collection goes with the set, in the ENC Charts tab.
    router.delete('/enc-store/:collection', (req: Request, res: Response) => {
      const id = (req.params as Record<string, string>).collection;
      if (!isValidCollectionId(id)) {
        res.status(400).json({ success: false, error: 'Invalid ENC collection id' });
        return;
      }
      if (collectionOwner(id)?.startsWith('chart-set:')) {
        res.status(409).json({
          success: false,
          error: 'These are the cells of a chart set; delete the chart set to remove them'
        });
        return;
      }
      void removeCollection(id).then(
        (removed) => {
          if (removed) {
            res.json({ success: true });
          } else {
            res.status(404).json({ success: false, error: 'ENC collection not found' });
          }
        },
        (err: unknown) => {
          res.status(500).json({
            success: false,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      );
    });

    registerOpenDataRoutes(
      () => openData,
      readonly,
      readwrite,
      router,
      () => props.odcAreaDownloads === true
    );
    registerWfsRoutes(
      {
        sources: wfsSources,
        proxy: () => wfsProxy,
        enabled: () => props.wfsProxy !== false,
        maxAgeDays: wfsMaxAgeDays,
        maxBytes: wfsMaxBytes,
        sourcesChanged: () => {
          if (wfsProxy) {
            refreshWfsSources(wfsProxy);
          }
        }
      },
      readonly,
      router
    );

    // ---- Chart sets (the ENC Charts tab) ----
    // Build a named bundle of ENC units picked on a map of the ENC index
    // (NOAA band-4 boxes and every other source's cells), then download
    // every cell they bring in and convert them once into a single MBTiles
    // named after the set.

    const CustomCatalogCreateBody = Type.Object({
      name: Type.String({ minLength: 1, maxLength: 120 })
    });
    const UnitIdList = Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
      maxItems: 20000
    });
    const CustomCatalogUpdateBody = Type.Object({
      name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
      selectedBand4ChartIds: Type.Optional(UnitIdList),
      selectedUnitIds: Type.Optional(UnitIdList)
    });

    // Map data: every unit of the ENC index, outline and labels only. The
    // first visit after a start waits for a download when nothing is cached;
    // later visits answer from memory and refresh a stale index in the
    // background. Registered BEFORE '/custom-catalogs/:id' so the literal
    // path wins over the param.
    readonly.get('/custom-catalogs/enc-index', (req: Request, res: Response) => {
      const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
      void (async () => {
        if (forceRefresh || !getEncIndex()) {
          await refreshEncIndex();
        } else if (internet?.mayRunBackground() ?? true) {
          refreshEncIndexIfStale();
        }
        const payload = getEncMapPayload();
        const fetchedAt = getEncIndex()?.fetchedAt ?? null;
        res
          .type('application/json')
          .send(
            `{"status":${JSON.stringify(getEncIndexStatus())},"fetchedAt":${JSON.stringify(fetchedAt)},"index":${payload ?? 'null'}}`
          );
      })();
    });

    readonly.get('/custom-catalogs', (_req: Request, res: Response) => {
      res.json(listCustomCatalogs().map((c) => decorateCatalog(c)));
    });

    readwrite.post('/custom-catalogs', (req: Request, res: Response) => {
      const body = parseBody(CustomCatalogCreateBody, req, res);
      if (!body) {
        return;
      }
      try {
        const catalog = createCustomCatalog(body.name);
        res.status(201).json(decorateCatalog(catalog));
      } catch (error) {
        res.status(400).json({
          success: false,
          error: error instanceof Error ? error.message : 'Failed to create catalog'
        });
      }
    });

    readonly.get('/custom-catalogs/:id', (req: Request, res: Response) => {
      const catalog = getCustomCatalog((req.params as Record<string, string>).id);
      if (!catalog) {
        res.status(404).json({ error: 'Custom catalog not found' });
        return;
      }
      res.json(decorateCatalog(catalog));
    });

    readwrite.put('/custom-catalogs/:id', (req: Request, res: Response) => {
      const id = (req.params as Record<string, string>).id;
      const catalog = getCustomCatalog(id);
      if (!catalog) {
        res.status(404).json({ error: 'Custom catalog not found' });
        return;
      }
      if (isCatalogBusy(id)) {
        res
          .status(409)
          .json({ error: 'Catalog is downloading/converting; try again when it finishes' });
        return;
      }
      const body = parseBody(CustomCatalogUpdateBody, req, res);
      if (!body) {
        return;
      }
      if (body.name !== undefined && body.name.trim() !== '') {
        catalog.name = body.name.trim();
      }
      if (body.selectedBand4ChartIds !== undefined || body.selectedUnitIds !== undefined) {
        if (body.selectedBand4ChartIds !== undefined) {
          catalog.selectedBand4ChartIds = Array.from(new Set(body.selectedBand4ChartIds));
        }
        if (body.selectedUnitIds !== undefined) {
          catalog.selectedUnitIds = Array.from(new Set(body.selectedUnitIds));
        }
        // `includedChartIds` and `chartVersions` keep describing what is
        // baked into the built chart; they change only at download time.
        // Any selection change requires a rebuild of the single combined chart.
        catalog.status = selectedUnitCount(catalog) === 0 ? 'empty' : 'out_of_date';
      }
      saveCustomCatalog(catalog);
      res.json(decorateCatalog(catalog));
    });

    router.delete('/custom-catalogs/:id', (req: Request, res: Response) => {
      const id = (req.params as Record<string, string>).id;
      if (isCatalogBusy(id)) {
        res.status(409).json({ error: 'Catalog is downloading/converting; cannot delete now' });
        return;
      }
      if (!deleteCustomCatalog(id)) {
        res.status(404).json({ error: 'Custom catalog not found' });
        return;
      }
      // The set's downloaded cells and their GDAL output go with it, and so
      // does its share of the ENC store.
      removeSetCache(id);
      removeCollectionOf(chartSetOwner(id)).catch((err: unknown) => {
        app.debug(
          `Could not remove the shared cells of chart set ${id}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      });
      cacheSizes.delete(id);
      // The produced .mbtiles (if any) is intentionally left in the chart
      // library — deleting the catalog definition is non-destructive. The user
      // can remove the chart itself from the My Charts tab.
      res.json({ success: true });
    });

    readwrite.post('/custom-catalogs/:id/download-convert', (req: Request, res: Response) => {
      const id = (req.params as Record<string, string>).id;
      const catalog = getCustomCatalog(id);
      if (!catalog) {
        res.status(404).json({ error: 'Custom catalog not found' });
        return;
      }
      if (selectedUnitCount(catalog) === 0) {
        res.status(400).json({ success: false, error: 'Select at least one chart area first' });
        return;
      }
      if (isCatalogBusy(id)) {
        res.status(409).json({ success: false, error: 'Already downloading/converting' });
        return;
      }
      const budgetMax = getCpuBudget().maxConcurrentConversions;
      if (getConversionSlotsInUse() >= budgetMax) {
        res.status(429).json({
          success: false,
          error: `Too many conversions running (max ${budgetMax}). Please wait for one to finish.`
        });
        return;
      }

      handleCustomCatalogDownloadConvert(catalog);
      res.json({ success: true, message: 'Download and conversion started' });
    });

    readonly.get('/custom-catalogs/:id/status', (req: Request, res: Response) => {
      const id = (req.params as Record<string, string>).id;
      const catalog = getCustomCatalog(id);
      if (!catalog) {
        res.status(404).json({ error: 'Custom catalog not found' });
        return;
      }
      res.json({
        ...decorateCatalog(catalog),
        busy: isCatalogBusy(id),
        progress: withoutLog(getCatalogProgress(id)),
        detail: getCatalogDetail(id)
      });
    });

    readwrite.post('/custom-catalogs/:id/cancel', (req: Request, res: Response) => {
      const id = (req.params as Record<string, string>).id;
      if (!isValidCatalogId(id)) {
        res.status(400).json({ success: false, error: 'Invalid catalog id' });
        return;
      }
      if (!isCatalogBusy(id)) {
        res.json({ success: true, message: 'Nothing running' });
        return;
      }
      requestCatalogCancel(id);
      setCatalogProgress(id, 'cancelling', 'Cancelling…');
      // Reflect it in the structured detail immediately so the next /status
      // poll shows "Cancelling…" rather than the last conversion frame.
      setCatalogDetail(id, {
        phase: 'cancelling',
        sectionLabel: 'Cancelling…',
        sectionPercent: -1
      });
      // Aborts the in-flight conversion (its container job is killed on
      // signalk-container >= 1.16.0, its worker processes are killed);
      // downloads stop between charts; older containers stop at a band
      // boundary.
      res.json({ success: true, message: 'Cancellation requested' });
    });

    readwrite.get('/custom-catalogs/:id/log', (req: Request, res: Response) => {
      const id = (req.params as Record<string, string>).id;
      if (!isValidCatalogId(id)) {
        res.status(400).json({ log: [], status: null });
        return;
      }
      // Default returns the whole log: the concatenated manager + s57 log can
      // be at most the sum of the two per-source caps, so this fallback never
      // truncates by default (at the cost of a larger payload on each poll —
      // callers that want less should pass an explicit ?tail=).
      const tail = resolveLogTail(
        req.query.tail,
        MAX_CATALOG_MANAGER_LOG_LINES + MAX_CONVERSION_LOG_LINES
      );
      const managerProgress = getCatalogProgress(id);
      const s57 = getS57Progress(id);
      // Manager progress carries the download phase; the S-57 converter carries
      // the detailed per-band conversion log. Concatenate for the full picture.
      const log = [...(managerProgress?.log ?? []), ...(s57?.log ?? [])];
      res.json({
        log: log.slice(-tail),
        status: managerProgress?.status ?? s57?.status ?? null,
        message: managerProgress?.message ?? s57?.message ?? ''
      });
    });
  };

  // Helper functions for catalog download routes (extracted to reduce nesting)

  function handleS57Download(
    res: Response,
    app: ExtendedServerAPI,
    url: string,
    chartNumber: string,
    catalogFile: string,
    zipfileDatetime: string | undefined,
    targetDir: string,
    chartPath: string,
    minzoom: number | undefined,
    maxzoom: number | undefined,
    chartTitle: string | undefined
  ): void {
    const tmpDownloadDir = path.join(app.getDataDirPath(), `s57-download-${Date.now()}`);
    fs.mkdirSync(tmpDownloadDir, { recursive: true });

    const jobId = downloadManager.createJob(url, tmpDownloadDir, chartNumber, { saveRaw: true });
    reservePendingConversion(jobId, chartNumber);

    trackInstall(chartNumber, catalogFile, zipfileDatetime ?? '', url);
    // Don't flag converting yet — the download still has to finish.
    // Setting it here made the catalog UI report "Converting…" all
    // through the (slow!) download phase. Flip it to true inside the
    // listener once the ZIP is on disk and processS57Zip is about to run.

    const s57Listener = async (job: DownloadJob): Promise<void> => {
      if (job.id !== jobId) {
        return;
      }
      downloadManager.removeListener('job-completed', s57Listener);
      downloadManager.removeListener('job-failed', s57FailListener);

      const zipFileName = job.extractedFiles?.[0] ?? job.targetFiles?.[0];
      const zipPath = zipFileName ? path.join(tmpDownloadDir, zipFileName) : null;

      if (!zipPath || !fs.existsSync(zipPath)) {
        app.debug(`S-57: no ZIP file found after download for ${chartNumber}`);
        rollbackInstall(chartNumber);
        cleanupDir(tmpDownloadDir);
        return;
      }

      setConvertingState(chartNumber, true);

      // Convert into a quarantine dir under getDataDirPath() so a
      // mid-conversion crash leaves a stale .mbtiles there, NOT in
      // the user's live chart library. Promote to targetDir only
      // after a successful conversion. The mkdir is inside the
      // guarded try so a sync throw (perms, disk full) goes through
      // the same cleanup as a conversion failure.
      let quarantineDir: string | null = null;
      const displayName = chartTitle ? cleanCatalogTitle(chartTitle) : undefined;
      const keeper = cellKeeper(
        'catalog',
        displayName || undefined,
        path.relative(chartPath, targetDir)
      );

      try {
        quarantineDir = makeUniqueQuarantineDir(app.getDataDirPath(), chartNumber);
        const result = await processS57Zip(
          zipPath,
          quarantineDir,
          chartNumber,
          (status, message) => {
            app.debug(`S-57 [${chartNumber}] ${status}: ${message}`);
          },
          {
            minzoom,
            maxzoom,
            displayName: displayName || undefined,
            displayDescription: chartTitle || undefined,
            keepCells: keeper.keepCells
          }
        );

        // Atomic move into the live chart library. If this throws
        // the catch below clears state — the install record gets
        // dropped and the user sees the catalog row return to
        // "Download & Convert".
        await promoteQuarantine(quarantineDir, [result.mbtilesFile], targetDir);
        await keeper.commit();

        setConvertingState(chartNumber, false);
        cleanupQuarantineDir(quarantineDir);
        cleanupDir(tmpDownloadDir);

        const relativePath = path.relative(chartPath, path.join(targetDir, result.mbtilesFile));
        setChartEnabled(relativePath, true);
        // Record the produced filename so the delete flow can find this
        // install record even when the converter renamed the file by
        // catalog title (e.g. chartNumber=2 → Port_of_Rotterdam_….mbtiles).
        setInstallFilename(chartNumber, relativePath);
        await refreshChartProviders();

        const chartId = result.mbtilesFile.replace(/\.mbtiles$/, '');
        if (chartProviders[chartId]) {
          const chartData = sanitizeProvider(chartProviders[chartId], 2);
          emitChartDelta(chartId, chartData);
        }
        app.debug(`S-57 conversion complete: ${result.mbtilesFile}`);
      } catch (convError) {
        app.error(
          `S-57 conversion failed for ${chartNumber}: ${convError instanceof Error ? convError.message : String(convError)}`
        );
        keeper.discard();
        rollbackInstall(chartNumber);
        setConvertingState(chartNumber, false);
        if (quarantineDir !== null) {
          cleanupQuarantineDir(quarantineDir);
        }
        cleanupDir(tmpDownloadDir);
      }
    };

    const s57FailListener = (job: DownloadJob): void => {
      if (job.id !== jobId) {
        return;
      }
      downloadManager.removeListener('job-completed', s57Listener);
      downloadManager.removeListener('job-failed', s57FailListener);
      rollbackInstall(chartNumber);
      setConvertingState(chartNumber, false);
      setS57Failed(chartNumber, job.error ?? 'Download failed');
      cleanupDir(tmpDownloadDir);
    };

    downloadManager.on('job-completed', s57Listener);
    downloadManager.on('job-failed', s57FailListener);

    app.debug(`S-57 catalog download started: ${chartNumber} from ${catalogFile}, job: ${jobId}`);
    res.json({ success: true, jobId, message: 'S-57 download and conversion job created' });
  }

  function handleRncDownload(
    res: Response,
    app: ExtendedServerAPI,
    url: string,
    chartNumber: string,
    catalogFile: string,
    zipfileDatetime: string | undefined,
    targetDir: string,
    chartPath: string
  ): void {
    const tmpDownloadDir = path.join(app.getDataDirPath(), `rnc-download-${Date.now()}`);
    fs.mkdirSync(tmpDownloadDir, { recursive: true });

    const jobId = downloadManager.createJob(url, tmpDownloadDir, chartNumber, { saveRaw: true });
    reservePendingConversion(jobId, chartNumber);

    trackInstall(chartNumber, catalogFile, zipfileDatetime ?? '', url);
    // Set converting state inside the listener once the download has
    // finished — see the comment on the s57 path; same fix.

    const rncListener = async (job: DownloadJob): Promise<void> => {
      if (job.id !== jobId) {
        return;
      }
      downloadManager.removeListener('job-completed', rncListener);
      downloadManager.removeListener('job-failed', rncFailListener);

      const zipFileName = job.extractedFiles?.[0] ?? job.targetFiles?.[0];
      const zipPath = zipFileName ? path.join(tmpDownloadDir, zipFileName) : null;

      if (!zipPath || !fs.existsSync(zipPath)) {
        app.debug(`RNC: no file found after download for ${chartNumber}`);
        rollbackInstall(chartNumber);
        cleanupDir(tmpDownloadDir);
        return;
      }

      setConvertingState(chartNumber, true);

      app.debug(`Starting RNC conversion for ${chartNumber}: ${zipPath}`);

      let quarantineDir: string | null = null;

      try {
        quarantineDir = makeUniqueQuarantineDir(app.getDataDirPath(), chartNumber);
        const result = await processRncZip(
          zipPath,
          quarantineDir,
          chartNumber,
          (status, message) => {
            app.debug(`RNC [${chartNumber}] ${status}: ${message}`);
          }
        );

        await promoteQuarantine(quarantineDir, result.mbtilesFiles, targetDir);

        setConvertingState(chartNumber, false);
        cleanupQuarantineDir(quarantineDir);
        cleanupDir(tmpDownloadDir);

        const firstRelative = result.mbtilesFiles[0]
          ? path.relative(chartPath, path.join(targetDir, result.mbtilesFiles[0]))
          : null;
        for (const mbtilesFile of result.mbtilesFiles) {
          const relativePath = path.relative(chartPath, path.join(targetDir, mbtilesFile));
          setChartEnabled(relativePath, true);
        }
        // Record the produced filename so the delete flow can clear
        // this install record by matching the filename. RNC catalogs
        // can produce multiple files per chart number; we track the
        // first — deleting any one of them clears the catalog badge.
        if (firstRelative) {
          setInstallFilename(chartNumber, firstRelative);
        }
        await refreshChartProviders();
        for (const mbtilesFile of result.mbtilesFiles) {
          const chartId = mbtilesFile.replace(/\.mbtiles$/, '');
          if (chartProviders[chartId]) {
            const chartData = sanitizeProvider(chartProviders[chartId], 2);
            emitChartDelta(chartId, chartData);
          }
        }
        app.debug(`RNC conversion complete for ${chartNumber}: ${result.mbtilesFiles.join(', ')}`);
      } catch (convError) {
        app.error(
          `RNC conversion failed for ${chartNumber}: ${convError instanceof Error ? convError.message : String(convError)}`
        );
        rollbackInstall(chartNumber);
        setConvertingState(chartNumber, false);
        if (quarantineDir !== null) {
          cleanupQuarantineDir(quarantineDir);
        }
        cleanupDir(tmpDownloadDir);
      }
    };

    const rncFailListener = (job: DownloadJob): void => {
      if (job.id !== jobId) {
        return;
      }
      downloadManager.removeListener('job-completed', rncListener);
      downloadManager.removeListener('job-failed', rncFailListener);
      rollbackInstall(chartNumber);
      setConvertingState(chartNumber, false);
      setRncFailed(chartNumber, job.error ?? 'Download failed');
      cleanupDir(tmpDownloadDir);
    };

    downloadManager.on('job-completed', rncListener);
    downloadManager.on('job-failed', rncFailListener);

    app.debug(`RNC catalog download started: ${chartNumber} from ${catalogFile}, job: ${jobId}`);
    res.json({ success: true, jobId, message: 'RNC download and conversion job created' });
  }

  function handlePilotDownload(
    res: Response,
    app: ExtendedServerAPI,
    url: string,
    chartNumber: string,
    catalogFile: string,
    zipfileDatetime: string | undefined,
    targetDir: string,
    chartPath: string
  ): void {
    const tmpDownloadDir = path.join(app.getDataDirPath(), `pilot-download-${Date.now()}`);
    fs.mkdirSync(tmpDownloadDir, { recursive: true });

    const jobId = downloadManager.createJob(url, tmpDownloadDir, chartNumber, { saveRaw: true });
    reservePendingConversion(jobId, chartNumber);

    trackInstall(chartNumber, catalogFile, zipfileDatetime ?? '', url);
    // Set converting state inside the listener once the download has
    // finished — see the comment on the s57 path; same fix.

    const pilotListener = async (job: DownloadJob): Promise<void> => {
      if (job.id !== jobId) {
        return;
      }
      downloadManager.removeListener('job-completed', pilotListener);
      downloadManager.removeListener('job-failed', pilotFailListener);

      const dlFileName = job.extractedFiles?.[0] ?? job.targetFiles?.[0];
      const dlPath = dlFileName ? path.join(tmpDownloadDir, dlFileName) : null;

      if (!dlPath || !fs.existsSync(dlPath)) {
        rollbackInstall(chartNumber);
        cleanupDir(tmpDownloadDir);
        return;
      }

      setConvertingState(chartNumber, true);

      let quarantineDir: string | null = null;

      try {
        quarantineDir = makeUniqueQuarantineDir(app.getDataDirPath(), chartNumber);
        const result = await processPilotTar(
          dlPath,
          quarantineDir,
          chartNumber,
          (status, message) => {
            app.debug(`Pilot [${chartNumber}] ${status}: ${message}`);
          }
        );

        await promoteQuarantine(quarantineDir, result.mbtilesFiles, targetDir);

        setConvertingState(chartNumber, false);
        cleanupQuarantineDir(quarantineDir);
        cleanupDir(tmpDownloadDir);

        for (const mbtilesFile of result.mbtilesFiles) {
          const relativePath = path.relative(chartPath, path.join(targetDir, mbtilesFile));
          setChartEnabled(relativePath, true);
        }
        // Commits the install (a record left in flight is rolled back on the
        // next start) and lets the delete flow find it, as for RNC charts.
        const firstFile = result.mbtilesFiles[0];
        if (firstFile) {
          setInstallFilename(
            chartNumber,
            path.relative(chartPath, path.join(targetDir, firstFile))
          );
        }
        await refreshChartProviders();
        for (const mbtilesFile of result.mbtilesFiles) {
          const chartId = mbtilesFile.replace(/\.mbtiles$/, '');
          if (chartProviders[chartId]) {
            const chartData = sanitizeProvider(chartProviders[chartId], 2);
            emitChartDelta(chartId, chartData);
          }
        }
        app.debug(`Pilot conversion complete: ${result.mbtilesFiles.join(', ')}`);
      } catch (convError) {
        app.error(
          `Pilot conversion failed: ${convError instanceof Error ? convError.message : String(convError)}`
        );
        rollbackInstall(chartNumber);
        setConvertingState(chartNumber, false);
        if (quarantineDir !== null) {
          cleanupQuarantineDir(quarantineDir);
        }
        cleanupDir(tmpDownloadDir);
      }
    };

    const pilotFailListener = (job: DownloadJob): void => {
      if (job.id !== jobId) {
        return;
      }
      downloadManager.removeListener('job-completed', pilotListener);
      downloadManager.removeListener('job-failed', pilotFailListener);
      rollbackInstall(chartNumber);
      setConvertingState(chartNumber, false);
      setRncFailed(chartNumber, job.error ?? 'Download failed');
      cleanupDir(tmpDownloadDir);
    };

    downloadManager.on('job-completed', pilotListener);
    downloadManager.on('job-failed', pilotFailListener);

    app.debug(`Pilot download started: ${chartNumber}, job: ${jobId}`);
    res.json({ success: true, jobId, message: 'Pilot chart download and conversion started' });
  }

  function handleShpBasemapDownload(
    res: Response,
    app: ExtendedServerAPI,
    url: string,
    chartNumber: string,
    catalogFile: string,
    zipfileDatetime: string | undefined,
    targetDir: string,
    chartPath: string
  ): void {
    const tmpDownloadDir = path.join(app.getDataDirPath(), `shp-download-${Date.now()}`);
    fs.mkdirSync(tmpDownloadDir, { recursive: true });

    const jobId = downloadManager.createJob(url, tmpDownloadDir, chartNumber, { saveRaw: true });
    reservePendingConversion(jobId, chartNumber);

    trackInstall(chartNumber, catalogFile, zipfileDatetime ?? '', url);
    // Set converting state inside the listener once the download has
    // finished — see the comment on the s57 path; same fix.

    const shpListener = async (job: DownloadJob): Promise<void> => {
      if (job.id !== jobId) {
        return;
      }
      downloadManager.removeListener('job-completed', shpListener);
      downloadManager.removeListener('job-failed', shpFailListener);

      const dlFileName = job.extractedFiles?.[0] ?? job.targetFiles?.[0];
      const dlPath = dlFileName ? path.join(tmpDownloadDir, dlFileName) : null;

      if (!dlPath || !fs.existsSync(dlPath)) {
        rollbackInstall(chartNumber);
        cleanupDir(tmpDownloadDir);
        return;
      }

      setConvertingState(chartNumber, true);

      let quarantineDir: string | null = null;

      try {
        quarantineDir = makeUniqueQuarantineDir(app.getDataDirPath(), chartNumber);
        const result = await processShpBasemap(
          dlPath,
          quarantineDir,
          chartNumber,
          (status, message) => {
            app.debug(`ShpBasemap [${chartNumber}] ${status}: ${message}`);
          }
        );

        await promoteQuarantine(quarantineDir, [result.mbtilesFile], targetDir);

        setConvertingState(chartNumber, false);
        cleanupQuarantineDir(quarantineDir);
        cleanupDir(tmpDownloadDir);

        const relativePath = path.relative(chartPath, path.join(targetDir, result.mbtilesFile));
        setChartEnabled(relativePath, true);
        setInstallFilename(chartNumber, relativePath);
        await refreshChartProviders();

        const chartId = result.mbtilesFile.replace(/\.mbtiles$/, '');
        if (chartProviders[chartId]) {
          const chartData = sanitizeProvider(chartProviders[chartId], 2);
          emitChartDelta(chartId, chartData);
        }
        app.debug(`ShpBasemap installed: ${result.mbtilesFile}`);
      } catch (convError) {
        app.error(
          `ShpBasemap conversion failed: ${convError instanceof Error ? convError.message : String(convError)}`
        );
        rollbackInstall(chartNumber);
        setConvertingState(chartNumber, false);
        if (quarantineDir !== null) {
          cleanupQuarantineDir(quarantineDir);
        }
        cleanupDir(tmpDownloadDir);
      }
    };

    const shpFailListener = (job: DownloadJob): void => {
      if (job.id !== jobId) {
        return;
      }
      downloadManager.removeListener('job-completed', shpListener);
      downloadManager.removeListener('job-failed', shpFailListener);
      rollbackInstall(chartNumber);
      setConvertingState(chartNumber, false);
      cleanupDir(tmpDownloadDir);
    };

    downloadManager.on('job-completed', shpListener);
    downloadManager.on('job-failed', shpFailListener);

    res.json({ success: true, jobId, message: 'Basemap download and conversion started' });
  }

  function sameStrings(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
  }

  function sameVersions(a: Record<string, string>, b: Record<string, string>): boolean {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
  }

  // A finished run's progress lingers for the UI, then goes; unless a newer
  // run of the same set has started meanwhile, whose log it would wipe.
  // Each run takes a number; a delayed clear only clears its own.
  const runCounters = new Map<string, number>();
  function startRun(setId: string): number {
    const run = (runCounters.get(setId) ?? 0) + 1;
    runCounters.set(setId, run);
    return run;
  }
  function clearFinishedRun(setId: string, run: number): void {
    if (runCounters.get(setId) === run) {
      clearCatalogProgress(setId);
    }
  }

  // The S-57 cells of a converted chart, kept in the shared ENC store when
  // `keepEncCells` is on, under the chart's path in the chart folder (it is
  // installed in `folder`, relative to the chart path): converting the chart
  // again replaces them. They are staged while the conversion's files are
  // on disk and replace the collection only once the chart is installed, so
  // a cancelled or failed conversion leaves the collection matching the
  // chart still installed. Cells from a folder on the server are copied, as
  // a hard link would share the user's own file.
  interface CellKeeper {
    keepCells: S57ConversionOptions['keepCells'];
    /** After the chart is installed, as `installedAs` when it was saved under another name; never fails the caller. */
    commit: (installedAs?: string) => Promise<void>;
    /** When the conversion ends any other way. */
    discard: () => void;
  }
  // Moves a chart file and the ENC cells kept for it together. The cells go first, so a
  // failure to move them leaves both where they were; when the file then cannot move, the
  // cells go back, cells untied from the destination included, and the route answers the
  // error either way.
  async function moveChartWithCells(
    basePath: string,
    sourcePath: string,
    targetPath: string
  ): Promise<void> {
    await moveChartCollection(
      path.relative(basePath, sourcePath),
      path.relative(basePath, targetPath),
      () => fs.promises.rename(sourcePath, targetPath)
    );
  }

  function cellKeeper(
    source: 'upload' | 'catalog' | 'local',
    name: string | undefined,
    folder: string
  ): CellKeeper {
    if (props.keepEncCells !== true) {
      return { keepCells: undefined, commit: () => Promise.resolve(), discard: () => {} };
    }
    let staged: StagedCollection | null = null;
    // The chart whose cells could not be kept: its earlier collection is untied once it is installed.
    let unkept: string | null = null;
    let stagedFor = '';
    // A collection that no longer matches the installed chart is untied, its cells kept.
    const untie = async (chart: string): Promise<void> => {
      await detachChartCollection(chart).catch((err: unknown) => {
        app.error(
          `Could not untie the old ENC cells of ${chart}: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    };
    return {
      keepCells: async (cells, mbtilesFile) => {
        staged?.discard();
        staged = null;
        const chart = path.join(folder, mbtilesFile);
        unkept = chart;
        staged = await stageCollection({
          owner: chartOwner(chart),
          preferredId: mbtilesFile,
          name: name ?? mbtilesFile.replace(/\.mbtiles$/, ''),
          kind: 'conversion',
          chart,
          source,
          cells: cells.map((base) => ({ base })),
          mode: source === 'local' ? 'copy' : 'link'
        });
        stagedFor = chart;
        unkept = null;
        return `Keeping ${String(staged.staged)} ENC cell(s) for other plugins once the chart is installed`;
      },
      commit: async (installedAs) => {
        const pending = staged;
        const failed = unkept;
        staged = null;
        unkept = null;
        const installed =
          installedAs === undefined ? (failed ?? stagedFor) : path.join(folder, installedAs);
        if (pending === null) {
          if (failed !== null) {
            await untie(installed);
          }
          return;
        }
        // The chart can be moved or removed while it is being installed; its cells then stay out.
        if (!fs.existsSync(path.join(props.chartPath || defaultChartsPath, installed))) {
          pending.discard();
          return;
        }
        try {
          const result = await pending.commit({
            owner: chartOwner(installed),
            chart: installed,
            preferredId: path.basename(installed)
          });
          app.debug(`Kept the ENC cells in the shared ENC store as "${result.id}"`);
        } catch (err) {
          app.error(
            `Could not keep the ENC cells: ${err instanceof Error ? err.message : String(err)}`
          );
          await untie(installed);
        }
      },
      discard: () => {
        staged?.discard();
        staged = null;
        unkept = null;
      }
    };
  }

  // What a reader of the ENC store finds of a collection: the store's
  // state, or for a chart set not shared yet whether it is downloading.
  function encCollectionState(id: string): EncCollectionStateInfo {
    const state = collectionState(id);
    if (state !== 'absent') {
      // A chart set whose collection took another id is read under that one.
      const stored = storedCollectionId(id);
      return stored !== null && stored !== id ? { state, collection: stored } : { state };
    }
    if (isValidCatalogId(id) && getCustomCatalog(id)) {
      return {
        state: 'pending',
        detail: isCatalogBusy(id) ? 'downloading' : 'not downloaded yet'
      };
    }
    return { state: 'absent' };
  }

  // The cells' extents from the ENC index, worked out again only when the
  // index changes.
  let extentsOf: { hash: string; extents: Map<string, CellExtent> } | null = null;
  function storedCellsIn(bbox: readonly [number, number, number, number]): EncAreaCell[] {
    // A peer's NaN, out-of-range or upside-down box would quietly leave cells out.
    if (!validBbox(bbox)) {
      throw new TypeError('bbox must be [west, south, east, north] in degrees');
    }
    const index = getEncIndex();
    if (index && extentsOf?.hash !== index.contentHash) {
      extentsOf = { hash: index.contentHash, extents: cellExtents(index) };
    }
    const collections = listCollectionsWithCells();
    return cellsIn(collections, bbox, index ? (extentsOf?.extents ?? new Map()) : new Map());
  }

  // A peer's request is background work: neither an index nor the area's charts are
  // downloaded while the link's state is still being worked out, as on a metered,
  // offline or captive link.
  const mayDownloadArea = (): true | string => {
    if (internet === null) {
      return true;
    }
    if (internet.deciding()) {
      return 'the connection is not known yet';
    }
    return internet.mayRunBackground() ? true : `it is ${internet.state() ?? 'not known yet'}`;
  };

  const logArea = (message: string): void => {
    console.log(`[charts-provider] ${message}`);
  };

  const { request: requestAnyArea, reset: resetAreaRequests } = createAreaRequester({
    enabled: () => props.encAreaDownloads === true,
    index: getEncIndex,
    refreshIndex: refreshEncIndexIfStale,
    mayDownload: mayDownloadArea,
    // The task asks mayDownload again, so a state that does not allow it waits once more.
    whenAllowed: (task) => {
      const gate = internet;
      if (gate === null) {
        task();
        return;
      }
      if (gate.deciding()) {
        void gate.firstStateKnown().then(() => {
          if (!stopped && internet === gate) {
            task();
          }
        });
        return;
      }
      gate.runWhenBackgroundAllowed(task);
    },
    later: (task, ms) => {
      const timer = setTimeout(task, ms);
      timer.unref();
      return () => {
        clearTimeout(timer);
      };
    },
    getSet: (id) => (isValidCatalogId(id) ? getCustomCatalog(id) : null),
    createSet: (name) => createCustomCatalog(name),
    saveSet: (set) => {
      const catalog = getCustomCatalog(set.id);
      if (catalog) {
        saveCustomCatalog({
          ...catalog,
          selectedBand4ChartIds: set.selectedBand4ChartIds,
          selectedUnitIds: set.selectedUnitIds,
          status: set.status as CustomCatalog['status']
        });
      }
    },
    busy: isCatalogBusy,
    slotFree: () => getConversionSlotsInUse() < getCpuBudget().maxConcurrentConversions,
    start: (set) => {
      const catalog = getCustomCatalog(set.id);
      if (catalog) {
        handleCustomCatalogDownloadConvert(catalog);
      }
    },
    // The data dir is the server's to give from start() on, not while the plugin is built.
    stateFile: () => path.join(app.getDataDirPath(), 'enc-area.json'),
    now: Date.now,
    log: logArea
  });

  const requestOpenDataArea = createOpenDataAreaRequest({
    enabled: () => props.odcAreaDownloads === true,
    charts: () => openData,
    mayDownload: mayDownloadArea,
    stateFile: () => path.join(app.getDataDirPath(), 'open-data-area.json'),
    now: Date.now,
    log: logArea
  });

  // A stopped plugin starts no download, though its routes stay mounted and a peer may
  // still hold the API it published; with the internet gate gone, one would start ungated.
  function requestArea(bbox: unknown, requester: string): EncAreaRequestResult {
    if (stopped) {
      return { accepted: false, started: false, reason: 'Charts Provider is stopped' };
    }
    return joinAreaAnswers(requestAnyArea(bbox, requester), requestOpenDataArea(bbox, requester));
  }

  // Share a chart set's kept cells in the ENC store, hard linked from its
  // cache; a set without cells has no collection. Never fails the caller.
  async function shareChartSet(setId: string, name: string, chart: string | null): Promise<void> {
    try {
      const cells = cachedCellSources(setId);
      if (cells.length === 0) {
        await removeCollectionOf(chartSetOwner(setId));
        return;
      }
      const result = await storeCollection({
        owner: chartSetOwner(setId),
        preferredId: setId,
        name,
        kind: 'chart-set',
        ...(chart !== null ? { chart } : {}),
        source: 'chart-set',
        cells,
        mode: 'link'
      });
      if (result.written.length > 0 || result.removed.length > 0) {
        app.debug(
          `ENC store ${result.id}: ${String(result.written.length)} cell(s) written, ` +
            `${String(result.removed.length)} removed`
        );
      }
    } catch (err) {
      app.debug(
        `Could not share the cells of chart set ${setId}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  // At start: share every saved set not being built (sets kept by a version
  // without the ENC store get their collection), and drop the collections
  // of sets deleted since.
  async function shareChartSets(savedSetIds: readonly string[]): Promise<void> {
    const saved = new Set(savedSetIds);
    for (const [setId, collectionId] of chartSetCollections()) {
      if (!saved.has(setId)) {
        await removeCollection(collectionId).catch((err: unknown) => {
          app.debug(
            `Could not remove the shared cells of deleted chart set ${setId}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        });
      }
    }
    for (const catalog of listCustomCatalogs()) {
      if (!isCatalogBusy(catalog.id)) {
        await shareChartSet(catalog.id, catalog.name, catalog.convertedChartPath);
      }
    }
  }

  // A set's cache size, read at most once a minute and not while a run is
  // changing it: the status route asks every two seconds during a run.
  const cacheSizes = new Map<string, { bytes: number; at: number }>();
  function chartSetCacheBytes(setId: string): number {
    const known = cacheSizes.get(setId);
    if (known && (isCatalogBusy(setId) || Date.now() - known.at < 60000)) {
      return known.bytes;
    }
    const bytes = setCacheBytes(setId);
    cacheSizes.set(setId, { bytes, at: Date.now() });
    return bytes;
  }

  // Augment a persisted chart set with derived, non-persisted fields the UI
  // needs: the freshness-aware effective status, the live included-cell
  // count, and any reasons it's out of date. Freshness needs the ENC index
  // (downloaded, or cached from an earlier start); without one this falls
  // back to the stored status, so it never blocks on the network.
  function decorateCatalog(catalog: CustomCatalog): CustomCatalog & {
    effectiveStatus: string;
    includedCount: number;
    updateReasons: string[];
    boxStates: Record<string, string>;
    missingUnitIds: string[];
    unreadableUnitIds: string[];
    cacheBytes: number;
  } {
    const chartPath = props.chartPath || defaultChartsPath;
    const cacheBytes = chartSetCacheBytes(catalog.id);
    const index = getEncIndex();
    if (!index) {
      return {
        ...catalog,
        effectiveStatus: selectedUnitCount(catalog) === 0 ? 'empty' : catalog.status,
        includedCount: catalog.includedChartIds.length,
        updateReasons: [],
        boxStates: {},
        missingUnitIds: [],
        unreadableUnitIds: [],
        cacheBytes
      };
    }
    const resolution = resolveChartSet(index, catalog);
    const mbtilesPresent =
      catalog.convertedChartPath !== null &&
      fs.existsSync(path.join(chartPath, catalog.convertedChartPath));
    const freshness = evaluateFreshness(catalog, resolution, (rel) =>
      fs.existsSync(path.join(chartPath, rel))
    );
    return {
      ...catalog,
      effectiveStatus: freshness.effectiveStatus,
      includedCount: resolution.includedChartIds.length,
      updateReasons: freshness.reasons,
      // Per-unit freshness by cell version. A unit is green only when the set
      // is cleanly converted and its MBTiles exists — a cancelled/failed build
      // or a deleted output shows red, matching the set-level status.
      boxStates: boxStatesForCatalog(catalog, resolution, mbtilesPresent),
      // Selected units the index no longer lists have nothing on the map to
      // click, so the UI offers to remove them.
      missingUnitIds: resolution.missingSelected,
      // Selected units listed in a form this version cannot read: the user
      // updates the plugin, and must not be offered to remove them.
      unreadableUnitIds: resolution.unreadableSelected,
      cacheBytes
    };
  }

  // Async download-and-convert flow for a chart set. Refreshes the ENC index,
  // resolves the cells the selected units bring in, downloads each archive
  // once into one combined tree, converts it once via processS57Directory,
  // and promotes the single MBTiles into the live chart library. The client
  // polls /custom-catalogs/:id/status and /log for progress.
  function handleCustomCatalogDownloadConvert(catalog: CustomCatalog): void {
    const id = catalog.id;
    const run = startRun(id);
    const chartPath = props.chartPath || defaultChartsPath;
    setCatalogBusy(id, true);
    clearCatalogProgress(id);
    setCatalogProgress(id, 'preparing', 'Resolving coverage…');
    setCatalogDetail(id, {
      phase: 'preparing',
      overallPercent: 0,
      sectionLabel: 'Resolving coverage…',
      sectionPercent: -1,
      downloadedChartIds: []
    });
    const stagedSoFar: string[] = [];

    // Abort controller for mid-job cancel: requestCatalogCancel(id) aborts it,
    // which kills the in-flight container job (signalk-container >= 1.16.0)
    // or kills the conversion's worker processes.
    const abortController = new AbortController();
    registerCatalogAbort(id, abortController);

    void (async () => {
      let quarantineDir: string | null = null;
      let convertingFlagged = false;
      // Claim a conversion slot once per run, for GDAL or tiling,
      // whichever comes first.
      const claimConversionSlot = (): void => {
        if (convertingFlagged) {
          return;
        }
        if (isConversionNameInUse(id)) {
          throw new Error(`${id} is already being converted. Please retry when it finishes.`);
        }
        const convertBudgetMax = getCpuBudget().maxConcurrentConversions;
        if (getConversionSlotsInUse() >= convertBudgetMax) {
          throw new Error(
            `Too many conversions running (max ${convertBudgetMax}). Please retry when one finishes.`
          );
        }
        setConvertingState(id, true);
        convertingFlagged = true;
      };
      // Inside the set's cache dir, so finished cells move into the cache by
      // a rename; removed however the run ends.
      let stagingRoot: string | null = null;
      try {
        stagingRoot = createStagingDir(id);
        const zipsDir = path.join(stagingRoot, 'zips');
        const freeBytes = freeDiskBytes(stagingRoot);
        if (freeBytes !== null && freeBytes < MIN_FREE_BYTES_FOR_CHART_SET) {
          throw new Error(
            `Only ${formatMegabytes(freeBytes)} free on the plugin's data disk; a chart set ` +
              `needs at least ${formatMegabytes(MIN_FREE_BYTES_FOR_CHART_SET)}. Free some space, then try again.`
          );
        }
        // Refresh the index so we download the current versions; a failed
        // refresh falls back to the copy already loaded.
        await refreshEncIndex();
        const index = getEncIndex();
        if (!index) {
          throw new Error(
            getEncIndexStatus().message ?? 'The ENC index has not been downloaded yet'
          );
        }
        const resolution = resolveChartSet(index, catalog);
        // Building without units this version cannot read would replace the
        // chart with one missing their cells; keep the old one instead.
        if (resolution.unreadableSelected.length > 0) {
          throw new Error(
            `${String(resolution.unreadableSelected.length)} selected area(s) need a newer ` +
              `version of this plugin (${resolution.unreadableSelected.join(', ')}). ` +
              'Update it from the App Store, then download again.'
          );
        }
        if (resolution.cells.length === 0) {
          throw new Error('No ENC charts match the selected chart areas');
        }
        appendCatalogLog(
          id,
          `Resolved ${resolution.cells.length} ENC cell(s) from ` +
            `${selectedUnitCount(catalog)} selected area(s)`
        );
        if (resolution.missingSelected.length > 0) {
          appendCatalogLog(
            id,
            `Note: no longer published: ${resolution.missingSelected.join(', ')}`
          );
        }
        const withUpdates = resolution.cells.filter((c) => c.updates.length > 0);
        if (withUpdates.length > 0) {
          appendCatalogLog(
            id,
            `Applying separately published updates to ${withUpdates.map((c) => c.name).join(', ')}`
          );
        }

        // Per-unit coverage so the map can fill each unit by the share of
        // its status cells downloaded.
        setCatalogDetail(id, { coverageByBox: resolution.coverageByUnit });

        // One toolchain for the whole run: the cache keeps each cell's
        // GeoJSON keyed by the GDAL build that wrote it, so the cells to read
        // again depend on it.
        const engine = await chooseConversionBackend({
          mountPaths: [stagingRoot, app.getDataDirPath()],
          debug: (msg) => {
            app.debug(msg);
          }
        });
        appendCatalogLog(id, `Conversion engine: ${describeBackend(engine.backend)}`);

        // 1-3. Bring the set's cache up to date: download and read with GDAL
        //      only the cells that are new or changed.
        const update = await updateSetCache(
          id,
          resolution.cells,
          stagingRoot,
          backendBuildId(engine.backend),
          {
            // Cells the cache already has count as landed for the map's fill.
            onPlan: (plan) => {
              stagedSoFar.push(
                ...plan.reuse.map((c) => c.name),
                ...plan.reexport.map((c) => c.name)
              );
              setCatalogDetail(id, { downloadedChartIds: [...stagedSoFar] });
            },
            download: (cells, encDir) =>
              downloadAndExtractEncs(cells, encDir, zipsDir, {
                onProgress: (done, total, label) => {
                  setCatalogProgress(id, 'downloading', `Downloading ${done}/${total}: ${label}`);
                  setCatalogDetail(id, {
                    phase: 'downloading',
                    overallPercent: 0,
                    sectionLabel: `Downloading ${done}/${total}`,
                    sectionPercent: total > 0 ? Math.round((done / total) * 100) : -1
                  });
                },
                // Flip the map area as each cell lands, rather than all at once.
                onStaged: (chartId) => {
                  stagedSoFar.push(chartId);
                  setCatalogDetail(id, { downloadedChartIds: [...stagedSoFar] });
                },
                onLog: (line) => appendCatalogLog(id, line),
                isAborted: () => isCatalogCancelRequested(id),
                signal: abortController.signal
              }),
            // Re-check the conversion budget right before claiming a slot:
            // GDAL and tiling are the CPU-heavy part. The admission check
            // at request time ran before the (long) download, so several sets
            // could have passed it and now be ready to convert together. This
            // synchronous check + setConvertingState pair is atomic in the
            // event loop, so it can't over-subscribe maxConcurrentConversions.
            beforeExport: (count) => {
              claimConversionSlot();
              setCatalogProgress(id, 'converting', `Reading ${String(count)} changed cell(s)…`);
              setCatalogDetail(id, {
                phase: 'converting',
                overallPercent: 0,
                sectionLabel: `Reading ${String(count)} changed cell(s)`,
                sectionPercent: -1
              });
            },
            exportCells: async (inDir, outDir) => {
              try {
                await exportS57CellsToGeoJSON(
                  inDir,
                  outDir,
                  id,
                  abortController.signal,
                  engine.backend
                );
              } finally {
                // The conversion below starts a fresh S-57 log for this set;
                // keep what GDAL reported, without its progress lines.
                for (const line of getS57Progress(id)?.log ?? []) {
                  if (!line.trim().startsWith('PROGRESS:')) {
                    appendCatalogLog(id, line);
                  }
                }
                clearS57Progress(id);
              }
            },
            isCancelled: () => isCatalogCancelRequested(id),
            log: (line) => appendCatalogLog(id, line)
          }
        );
        // Other plugins read the set's cells as soon as they are current.
        await shareChartSet(id, catalog.name, catalog.convertedChartPath);
        // Nothing to download or read again and the chart already built from
        // exactly these cells: building it again would give the same file.
        const chartFile =
          catalog.convertedChartPath !== null
            ? path.join(chartPath, catalog.convertedChartPath)
            : null;
        if (
          !update.changed &&
          catalog.status === 'converted' &&
          catalog.buildRevision === CHART_SET_BUILD_REVISION &&
          chartFile !== null &&
          fs.existsSync(chartFile) &&
          sameStrings(catalog.includedChartIds, update.used) &&
          sameVersions(catalog.chartVersions, update.versions)
        ) {
          const label = update.partial
            ? 'Some cells could not be read; the chart is unchanged'
            : 'Nothing changed';
          appendCatalogLog(
            id,
            update.partial
              ? 'Some cells could not be downloaded or read again (see above), so the chart is unchanged; the next update tries them again.'
              : 'Nothing changed since the chart was built; it is current.'
          );
          setCatalogProgress(id, 'completed', label);
          setCatalogDetail(id, {
            phase: 'completed',
            overallPercent: 100,
            sectionLabel: label,
            sectionPercent: 100
          });
          setTimeout(() => clearFinishedRun(id, run), 8000);
          return;
        }
        const partialDownload = update.partial;
        claimConversionSlot();

        // Persist the snapshot of what bakes into the MBTiles: the cached
        // cells and their versions, not the full requested set. A cell that
        // failed without an earlier copy is left out, so freshness
        // (recomputed full vs stored) flags it and per-unit state shows the
        // affected units as needing a refresh. A cell kept at an earlier
        // version records that version, with the same effect.
        catalog.includedChartIds = update.used;
        catalog.chartVersions = update.versions;
        catalog.downloadedChartIds = update.used;
        catalog.lastDownloadedAt = new Date().toISOString();
        catalog.status = 'downloaded';
        saveCustomCatalog(catalog);

        // 4. Convert every cached cell once → one MBTiles in the quarantine.
        setCatalogProgress(id, 'converting', 'Converting combined ENC set…');
        setCatalogDetail(id, {
          phase: 'converting',
          overallPercent: 0,
          sectionLabel: 'Starting conversion…',
          sectionPercent: -1
        });
        quarantineDir = makeUniqueQuarantineDir(app.getDataDirPath(), id);
        const conv = await processS57Directory(
          cellsDir(id),
          quarantineDir,
          id,
          (status, message) => setCatalogProgress(id, status, message),
          {
            displayName: catalog.name,
            displayDescription: `Chart set: ${catalog.name}`,
            isAborted: () => isCatalogCancelRequested(id),
            // GDAL already ran on every cell; build from its cached output.
            geojsonFor: cachedGeojsonFor(id),
            backend: engine.backend,
            // The overall (convert-only) bar treats each band's tippecanoe
            // pass (one bucket on the WebAssembly toolchain, which tiles
            // every band at once) plus the final combine as equal slices, so
            // it rises monotonically through the whole conversion.
            onProgress: (p) => {
              // Once cancel is requested, the in-flight conversion is being
              // stopped but may emit a few more progress lines before it
              // dies. Don't let those overwrite the "Cancelling…" state —
              // otherwise the UI flips back to "running" until it unwinds.
              if (isCatalogCancelRequested(id)) {
                setCatalogDetail(id, {
                  phase: 'cancelling',
                  sectionLabel: 'Cancelling…',
                  sectionPercent: -1
                });
                return;
              }
              const hasJoin = p.bucketCount >= 2;
              const denom = p.bucketCount + (hasJoin ? 1 : 0);
              const pct = p.bucketPercent >= 0 ? p.bucketPercent : 0;
              const perBand = p.bucketCount > 1 ? ` (${p.bucketIndex} of ${p.bucketCount})` : '';
              const bucketPrefix = p.bucketCount > 1 ? `${p.bucketLabel} — ` : '';
              let overall: number;
              let sectionLabel: string;
              let sectionPercent: number;
              if (p.stage === 'join') {
                // Clamp: with a single bucket (no dedicated join slot) the
                // join collapses to a file move and emits 100%, which would
                // otherwise compute >100 here.
                overall =
                  denom > 0
                    ? Math.min(100, Math.round(((p.bucketCount + pct / 100) / denom) * 100))
                    : 99;
                sectionLabel = `Combining ${p.bucketCount} tile sets`;
                sectionPercent = p.bucketPercent;
              } else if (p.stage === 'export') {
                overall = denom > 0 ? Math.round(((p.bucketIndex - 1) / denom) * 100) : 0;
                sectionLabel = `${bucketPrefix}Reading charts${perBand}`;
                sectionPercent = p.bucketPercent;
              } else {
                overall =
                  denom > 0 ? Math.round(((p.bucketIndex - 1 + pct / 100) / denom) * 100) : 0;
                sectionLabel = `${bucketPrefix}Generating tiles${perBand}`;
                sectionPercent = Math.round(pct);
              }
              setCatalogDetail(id, {
                phase: p.stage === 'join' ? 'joining' : 'converting',
                overallPercent: overall,
                sectionLabel,
                sectionPercent
              });
            },
            signal: abortController.signal
          },
          stagingRoot
        );

        // 3. Promote the single output into the live chart library (root).
        await promoteQuarantine(quarantineDir, [conv.mbtilesFile], chartPath);
        setChartEnabled(conv.mbtilesFile, true);

        catalog.convertedChartPath = conv.mbtilesFile;
        catalog.buildRevision = CHART_SET_BUILD_REVISION;
        catalog.lastConvertedAt = new Date().toISOString();
        // Only a complete bundle counts as up-to-date. A partial download
        // produced a chart that omits some cells, so leave it out_of_date and
        // the UI flags it for a rebuild (which retries the failed cells).
        catalog.status = partialDownload ? 'out_of_date' : 'converted';
        saveCustomCatalog(catalog);
        // Names the chart now built from the set's shared cells.
        await shareChartSet(id, catalog.name, catalog.convertedChartPath);

        await refreshChartProviders();
        const chartId = conv.mbtilesFile.replace(/\.mbtiles$/, '');
        if (chartProviders[chartId]) {
          emitChartDelta(chartId, sanitizeProvider(chartProviders[chartId], 2));
        }

        setCatalogProgress(id, 'completed', `Created ${conv.mbtilesFile}`);
        setCatalogDetail(id, {
          phase: 'completed',
          overallPercent: 100,
          sectionLabel: `Created ${conv.mbtilesFile}`,
          sectionPercent: 100
        });
        appendCatalogLog(id, `Done: ${conv.mbtilesFile}`);
        // Let the completed state linger briefly, then clear so the UI settles
        // onto the persisted 'converted' status.
        setTimeout(() => clearFinishedRun(id, run), 8000);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (isCatalogCancelRequested(id)) {
          appendCatalogLog(id, 'Cancelled by user.');
          setCatalogProgress(id, 'cancelled', 'Cancelled');
          setCatalogDetail(id, {
            phase: 'cancelled',
            sectionLabel: 'Cancelled',
            sectionPercent: -1
          });
          // Drop the cancelled state after a short linger.
          setTimeout(() => clearFinishedRun(id, run), 6000);
        } else {
          app.error(`Custom catalog ${id} download/convert failed: ${msg}`);
          setCatalogFailed(id, msg);
          setCatalogDetail(id, { phase: 'failed', sectionLabel: msg, sectionPercent: -1 });
        }
        // Mark out_of_date (unless it had a prior good conversion) so the UI
        // shows the coverage needs a (re)build.
        const latest = getCustomCatalog(id);
        if (latest && selectedUnitCount(latest) > 0 && latest.status !== 'converted') {
          latest.status = 'out_of_date';
          saveCustomCatalog(latest);
        }
      } finally {
        if (convertingFlagged) {
          setConvertingState(id, false);
        }
        if (quarantineDir !== null) {
          cleanupQuarantineDir(quarantineDir);
        }
        if (stagingRoot !== null) {
          cleanupDir(stagingRoot);
        }
        cacheSizes.delete(id);
        clearCatalogCancel(id);
        setCatalogBusy(id, false);
      }
    })();
  }

  // An Open Data Charts set's chart was built, renamed or removed.
  const openDataChartsChanged = async (change: {
    written?: string;
    removed?: string;
    surfaces?: true;
  }): Promise<void> => {
    if (change.surfaces) {
      await surfacesChanged(change);
      return;
    }
    if (change.written !== undefined) {
      setChartEnabled(change.written, true);
    }
    await refreshChartProviders();
    if (change.removed !== undefined) {
      emitChartDelta(chartIdFromFilename(path.basename(change.removed)), null);
    }
    if (change.written !== undefined) {
      const chartId = chartIdFromFilename(path.basename(change.written));
      if (chartProviders[chartId]) {
        emitChartDelta(chartId, sanitizeProvider(chartProviders[chartId], 2));
      }
    }
  };

  // A set's depth surfaces are an exchange set folder, whose chart the loader names; a
  // collision can move that identifier, or another exchange set's, on any refresh.
  const surfacesChanged = async (change: { written?: string; removed?: string }): Promise<void> => {
    const chartPaths = (): Map<string, string> =>
      new Map(
        Object.entries(chartProviders).map(([id, provider]) => [
          id,
          path.resolve(provider._filePath)
        ])
      );
    const before = chartPaths();
    await refreshChartProviders();
    const folder =
      change.written === undefined
        ? undefined
        : path.resolve(props.chartPath || defaultChartsPath, change.written);
    for (const id of surfaceChartsToAnnounce(before, chartPaths(), folder)) {
      const now = Object.hasOwn(chartProviders, id) ? chartProviders[id] : undefined;
      emitChartDelta(id, now ? sanitizeProvider(now, 2) : null);
    }
  };

  const registerAsProvider = (): void => {
    app.debug('** Registering as Resource Provider for `charts` **');
    try {
      app.registerResourceProvider({
        type: 'charts',
        methods: {
          listResources: (params) => {
            app.debug(`** listResources() ${JSON.stringify(params)}`);
            touchOnlineTime(Object.values(chartProviders));
            return Promise.resolve(
              // A chart this server has is served from its own copy.
              {
                ...masterCharts?.charts(),
                ...Object.fromEntries(
                  Object.entries(chartProviders).map(([k, provider]) => [
                    k,
                    sanitizeProvider(provider, 2)
                  ])
                )
              }
            );
          },
          getResource: (id) => {
            app.debug(`** getResource() ${id}`);
            const provider = Object.hasOwn(chartProviders, id) ? chartProviders[id] : undefined;
            if (provider) {
              touchOnlineTime([provider]);
              return Promise.resolve(sanitizeProvider(provider, 2));
            }
            const fromMaster = masterCharts?.chart(id);
            if (fromMaster) {
              return Promise.resolve(fromMaster);
            }
            throw new Error('Chart not found!');
          },
          setResource: (id, value) => {
            throw new Error(`Not implemented!\n Cannot set ${id} to ${JSON.stringify(value)}`);
          },
          deleteResource: (id) => {
            throw new Error(`Not implemented!\n Cannot delete ${id}`);
          }
        }
      });
    } catch {
      app.debug('Failed Provider Registration!');
    }
  };

  // Rescans the charts directory and swaps in the new provider map.
  // Returns true on success; on a failed scan (findCharts rejects) the
  // existing chartProviders map is left untouched — an unreadable charts
  // directory must not drop every served chart — and false is returned so
  // the refresh hook / POST /refresh can report the failure. Never rejects:
  // fire-and-forget callers (download completion) rely on that.
  // Multihelm speaks in `/`-separated paths; chart and install state are
  // keyed by the platform's own.
  const nativeRelPath = (relPath: string): string => relPath.split('/').join(path.sep);

  let chartRefresh: ChartRefreshQueue | null = null;
  const deletedCharts = new DeletedCharts();

  const newChartRefresh = (chartPath: string): ChartRefreshQueue =>
    new ChartRefreshQueue({
      refresh: () => refreshChartProviders(),
      announce: (relPaths) => {
        for (const relPath of relPaths) {
          const chartId = chartIdFromFilename(path.basename(relPath));
          const provider = chartProviders[chartId] as ChartProvider | undefined;
          emitChartDelta(chartId, provider ? sanitizeProvider(provider, 2) : null);
        }
      },
      drop: (relPath) => {
        deletedCharts.mark(path.resolve(chartPath, nativeRelPath(relPath)));
        const chartId = chartIdFromFilename(path.basename(relPath));
        const provider = chartProviders[chartId] as ChartProvider | undefined;
        // Chart ids are file stems, so another folder's file of the same name
        // may be the one served: that one stays.
        if (
          provider === undefined ||
          path.resolve(provider._filePath) !== path.resolve(chartPath, nativeRelPath(relPath))
        ) {
          return;
        }
        Reflect.deleteProperty(chartProviders, chartId);
        closeProviderHandles([provider]);
        emitChartDelta(chartId, null);
      }
    });

  const startMultihelm = (chartPath: string): void => {
    // Test harnesses and very old servers have no PropertyValues.
    if (typeof (app as Partial<ExtendedServerAPI>).onPropertyValues !== 'function') {
      return;
    }
    const refresh = newChartRefresh(chartPath);
    chartRefresh = refresh;
    const datasets = (): DatasetDefinition[] => [
      chartsDataset({
        chartPath: () => chartPath,
        isEnabled: isChartEnabled,
        setEnabled: setChartEnabled,
        chartsChanged: (relPaths) => {
          refresh.changed(relPaths);
          return Promise.resolve();
        },
        chartDeleted: (relPath) => {
          refresh.deleted(relPath);
          removeInstallByFilename(nativeRelPath(relPath));
          return Promise.resolve();
        }
      }),
      encDataset(
        {
          ready: () => listCollectionsWithCells().filter((c) => collectionState(c.id) === 'ready'),
          filePath: storedFilePath,
          owner: collectionOwner,
          ownerFor: (id, chart) => (chart !== undefined ? chartOwner(chart) : `detached:${id}`),
          store: storeCollection,
          remove: removeCollection
        },
        pluginDataDir
      )
    ];
    const link = linkMultihelm(app, datasets, {
      debug: (msg) => {
        app.debug(msg);
      },
      error: (msg) => {
        app.error(msg);
      }
    });
    multihelm = link;
    unsubscribeEncForMultihelm = onEncStoreChange(() => {
      link.changed();
    });
  };

  const startTidalCurrents = (dir: string): void => {
    if (typeof (app as Partial<ExtendedServerAPI>).onPropertyValues !== 'function') {
      return;
    }
    const feed = new TidalCurrentsFeed({
      dir,
      radiusNm: props.tidalCurrentsRadiusNm ?? DEFAULT_RADIUS_NM,
      position: () => readVesselPosition(app.getSelfPath('navigation.position')),
      log: {
        debug: (msg) => {
          app.debug(msg);
        },
        error: (msg) => {
          app.error(msg);
        }
      }
    });
    tidalCurrents = feed;
    unsubscribeTidalCurrents = app.onPropertyValues(TIDAL_CURRENTS_PROPERTY, (values) => {
      const value = values.at(-1)?.value;
      feed.connect(isTidalCurrentsHandle(value) ? value : null);
    });
  };

  const stopTidalCurrents = (): void => {
    unsubscribeTidalCurrents?.();
    unsubscribeTidalCurrents = null;
    tidalCurrents?.stop();
    tidalCurrents = null;
  };

  const startMasterCharts = (): void => {
    if (typeof (app as Partial<ExtendedServerAPI>).onPropertyValues !== 'function') {
      return;
    }
    masterCharts = new MasterCharts(
      app,
      (chartId, chart) => {
        if (!Object.hasOwn(chartProviders, chartId)) {
          emitChartDelta(chartId, chart);
        }
      },
      {
        debug: (msg) => {
          app.debug(msg);
        },
        error: (msg) => {
          app.error(msg);
        }
      }
    );
  };

  const stopMultihelm = (): void => {
    masterCharts?.stop();
    masterCharts = null;
    unsubscribeEncForMultihelm?.();
    unsubscribeEncForMultihelm = null;
    multihelm?.stop();
    multihelm = null;
    chartRefresh?.stop();
    chartRefresh = null;
  };

  const refreshChartProviders = async (): Promise<boolean> => {
    onlineAddedCache = null;
    onlineAddedGeneration++;
    const scanNumber = ++refreshesStarted;
    try {
      // getDefaultChartsPath() (not the raw field) so a refresh requested
      // before start() has run still resolves the computed default path.
      const chartPath = props.chartPath || getDefaultChartsPath();
      const started = lifecycle;
      const scan = deletedCharts.begin();
      let charts: Record<string, ChartProvider>;
      try {
        charts = await findCharts(chartPath, resolveOnlineChart, getLandIndex() !== null);
      } catch (error) {
        deletedCharts.release(scan);
        throw error;
      }
      if (stopped || lifecycle !== started) {
        deletedCharts.release(scan);
        closeProviderHandles(Object.values(charts));
        return false;
      }
      // Scans overlap (a catalog change, a route, a save); one started earlier must not replace
      // what a later one installed. The charts served are at least as new as this scan's.
      if (scanNumber < refreshInstalled) {
        deletedCharts.release(scan);
        closeProviderHandles(Object.values(charts));
        return true;
      }
      refreshInstalled = scanNumber;
      closeProviderHandles(deletedCharts.finish(scan, charts));
      pruneRasterTileCacheFor(charts);

      // Close the handles of the map being replaced — findCharts reopened
      // every chart, so the old provider objects would otherwise leak.
      const previous = chartProviders;
      chartProviders = partitionVisibleCharts(chartPath, charts);
      announceReplacedFiles(previous);
      closeProviderHandles(Object.values(previous));
      syncOnlineTime();
      syncCatalogues();
      s100Changes.notify();
      pruneStaleInstalls(Object.keys(charts), chartPath);

      app.debug(`Chart providers refreshed: ${Object.keys(chartProviders).length} enabled charts`);
      multihelm?.changed();
      return true;
    } catch (error) {
      app.error(
        `Failed to refresh chart providers: ${error instanceof Error ? error.message : String(error)}`
      );
      return false;
    }
  };

  const startCatalogUpdateChecker = (): void => {
    const doCheck = async (): Promise<void> => {
      try {
        if (getCatalogsWithInstalledCharts().length === 0) {
          return;
        }
        const gate = internet;
        if (gate) {
          await gate.firstStateKnown();
          if (internet !== gate || !gate.mayRunBackground()) {
            app.debug(
              `Chart catalog check skipped: the internet connection is ${gate.state() ?? 'gone'}`
            );
            return;
          }
        }

        app.debug('Checking the chart catalog for chart updates');
        await refreshCatalog();

        const updates = checkForUpdates();
        if (updates.length > 0) {
          app.debug(`Found ${updates.length} chart update(s) available from catalog`);
          if (props.disableUpdateNotifications) {
            app.debug('Chart update notifications are disabled; skipping notification emit');
          } else {
            emitCatalogUpdateNotification(updates);
          }
        }
      } catch (error) {
        app.debug(
          `Catalog update check failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    };

    setTimeout(() => void doCheck(), 10000);
    catalogUpdateInterval = setInterval(() => void doCheck(), 24 * 60 * 60 * 1000);
  };

  const emitCatalogUpdateNotification = (
    updates: { title?: string; chartNumber?: string }[]
  ): void => {
    try {
      const chartNames = updates.map((u) => u.title ?? u.chartNumber ?? '').join(', ');
      app.handleMessage(PLUGIN_ID, {
        updates: [
          {
            values: [
              {
                path: `notifications.plugins.${PLUGIN_ID}.chartCatalogUpdate` as Path,
                value: {
                  state: ALARM_STATE.warn,
                  method: [ALARM_METHOD.visual],
                  message: `${updates.length} chart update${updates.length !== 1 ? 's' : ''} available from Chart Catalog: ${chartNames}`
                }
              }
            ]
          }
        ]
      });
      app.debug(`Catalog update notification emitted for ${updates.length} chart(s)`);
    } catch (error) {
      app.error(
        `Failed to emit catalog update notification: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  };

  // A file replaced in place keeps its id and path but gets new tile URLs. The callers of a
  // reload announce only what they changed, so the reload announces these itself.
  const announceReplacedFiles = (previous: Record<string, ChartProvider>): void => {
    for (const [id, provider] of Object.entries(chartProviders)) {
      const was = Object.hasOwn(previous, id) ? previous[id] : undefined;
      if (was && was._filePath === provider._filePath && was._revision !== provider._revision) {
        emitChartDelta(id, sanitizeProvider(provider, 2));
      }
    }
  };

  /**
   * Announces what a refresh of the providers changed: a removal for each chart gone, and the
   * chart for each one new or now read from another place (moved). Returns how many deltas
   * it emitted.
   */
  const emitProviderChanges = (before: Record<string, ChartProvider>): number => {
    let emitted = 0;
    // Own keys only: a chart may be named like an Object property (`constructor`).
    for (const id of Object.keys(before)) {
      if (!Object.hasOwn(chartProviders, id)) {
        emitChartDelta(id, null);
        emitted++;
      }
    }
    for (const [id, provider] of Object.entries(chartProviders)) {
      const was = Object.hasOwn(before, id) ? before[id] : undefined;
      if (was?._filePath !== provider._filePath) {
        emitChartDelta(id, sanitizeProvider(provider, 2));
        emitted++;
      }
    }
    return emitted;
  };

  const emitChartDelta = (chartId: string, localValue: SanitizedChart | null): void => {
    // A chart gone here may still be served by another file with its id, or by the master.
    const remaining = Object.hasOwn(chartProviders, chartId) ? chartProviders[chartId] : undefined;
    const chartValue =
      localValue ??
      (remaining ? sanitizeProvider(remaining, 2) : masterCharts?.chart(chartId)) ??
      null;
    try {
      app.handleMessage(
        PLUGIN_ID,
        {
          updates: [
            {
              values: [
                {
                  path: `resources.charts.${chartId}` as Path,
                  value: chartValue
                }
              ]
            }
          ]
        },
        SKVersion.v2
      );
      recordAnnounced(chartId);
      s100Changes.notify(chartId);
      app.debug(`Delta emitted for chart: ${chartId}, value: ${chartValue ? 'data' : 'null'}`);
    } catch (error) {
      app.error(
        `Failed to emit delta for chart ${chartId}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  };

  return plugin;
};

const CHART_TILES_PROPERTY = 'chartTiles';
// What `res.sendFile` answers 404 for: no such tile file.
const MISSING_FILE_CODES = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'EISDIR']);

/** Charts whose tiles this plugin has: not online charts, nor S-100 datasets. */
const hasTiles = (provider: ChartProvider): boolean =>
  provider._fileFormat !== 'online' &&
  provider._fileFormat !== 's101' &&
  provider._fileFormat !== 'hdf5' &&
  provider._fileFormat !== 'gml';

const servedOnV1 = hasTiles;

/**
 * An S-101 chart's cell list. Each file's URL is relative to the list's, so
 * it also leads to the file through a proxy, such as Multihelm's to a master.
 */
const s101CellList = (set: S101ExchangeSet, runtime: S100Runtime | undefined): S101CellList => ({
  product: S101_PRODUCT,
  catalogue: 'catalogue',
  ...(runtime ? { runtime } : {}),
  cells: set.cells.map((cell) => ({
    ...cell,
    bounds: [...cell.bounds],
    files: cell.files.map((file) => `cells/${encodeURIComponent(file)}`)
  }))
});

/** The product whose portrayal catalogue draws a chart, if one does. */
const catalogueProduct = (provider: ChartProvider): CatalogueProduct | undefined =>
  provider._s101 ? S101_PRODUCT : provider._datasets?.product;

/** A dataset product's list, each file's URL relative to the list's. */
const datasetList = (set: DatasetExchangeSet, runtime: S100Runtime | undefined): DatasetList => ({
  product: set.product,
  catalogue: 'catalogue',
  ...(runtime ? { runtime } : {}),
  datasets: set.datasets.map((dataset) => ({
    ...dataset,
    bounds: [...dataset.bounds],
    file: `datasets/${encodeURIComponent(dataset.file)}`
  }))
});

const sanitizeProvider = (provider: ChartProvider, version: 1 | 2 = 1): SanitizedChart => {
  const urlVersion = chartTileVersion(provider);
  let v: Record<string, unknown>;
  if (version === 1) {
    v = { ...provider.v1 };
    (v as { tilemapUrl: string }).tilemapUrl = versionedTileUrl(
      (v.tilemapUrl as string).replace('~tilePath~', chartTilesPath),
      urlVersion
    );
  } else {
    v = { ...provider.v2 };
    (v as { url: string }).url = (v.url as string | undefined)
      ? versionedTileUrl((v.url as string).replace('~tilePath~', chartTilesPath), urlVersion)
      : '';
  }

  const {
    _filePath,
    _fileFormat,
    _mbtilesHandle,
    _pmtilesHandle,
    _flipY,
    _catalogId,
    _offlineSource,
    _keepTiles,
    _mask,
    _areaDownload,
    _exportTerms,
    _areaDownloadLimits,
    _vectorLayers,
    _attribution,
    _openDataSet,
    _revision,
    _s101,
    _datasets,
    v1: _v1,
    v2: _v2,
    ...rest
  } = provider;
  return { ...rest, ...v };
};

const ensureDirectoryExists = (dirPath: string): boolean => {
  try {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
    return true;
  } catch {
    return false;
  }
};

// Probe whether an EXISTING directory is usable as a chart root, without
// creating it. Used for the injected host charts mount: we must NOT mkdir a
// missing mount (that silently shadows it with an ephemeral in-container dir),
// so we check existence + usability separately instead of create-on-demand.
// Requires an actual directory (W_OK alone would accept a writable regular
// file) with both write AND execute/search permission (X_OK — needed to
// traverse into it to read/write chart files).
const isDirWritable = (dirPath: string): boolean => {
  try {
    if (!fs.statSync(dirPath).isDirectory()) {
      return false;
    }
    fs.accessSync(dirPath, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const cleanupEmptyParents = (deletedPath: string, stopAt: string): void => {
  try {
    let parent = path.dirname(deletedPath);
    const normalizedStop = path.normalize(stopAt);
    while (path.normalize(parent) !== normalizedStop) {
      const contents = fs.readdirSync(parent);
      if (contents.length === 0) {
        fs.rmdirSync(parent);
        parent = path.dirname(parent);
      } else {
        break;
      }
    }
  } catch {
    // ignore
  }
};

const cleanupDir = (dirPath: string): void => {
  try {
    if (fs.existsSync(dirPath)) {
      fs.rmSync(dirPath, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup errors
  }
};

const tileFileName = (provider: ChartProvider, z: number, x: number, y: number): string => {
  const { format, _flipY } = provider;
  const flippedY = Math.pow(2, z) - 1 - y;
  return `${z}/${x}/${_flipY ? flippedY : y}.${format}`;
};

const tileFilePath = (provider: ChartProvider, z: number, x: number, y: number): string =>
  provider._filePath ? path.resolve(provider._filePath, tileFileName(provider, z, x, y)) : '';

// A plugin update can change what is served from the same file (overzoomed and blank
// vector tiles), so the plugin's version is part of the tiles' version too.
const chartTileVersion = (provider: ChartProvider): string | undefined =>
  hasTiles(provider) && provider._revision !== undefined
    ? tileVersion(`${pluginVersion}\0${provider._revision}`)
    : undefined;

const tileRequestOf = (req: Request): TileRequest => ({
  version: typeof req.query.v === 'string' ? req.query.v : undefined,
  ifNoneMatch: req.get('if-none-match')
});

// A tile that exists, or a 304 when the client's copy of it is current. Only a tile
// found gets a 304: a missing one stays a 404 whatever the client sends.
const sendTile = (
  res: Response,
  caching: TileCaching,
  headers: Record<string, string>,
  data: Uint8Array
): void => {
  if (caching.notModified) {
    res.writeHead(304, caching.headers);
    res.end();
    return;
  }
  res.writeHead(200, { ...headers, ...caching.headers });
  res.end(data);
};

const serveTileFromFilesystem = (
  res: Response,
  provider: ChartProvider,
  z: number,
  x: number,
  y: number,
  request: TileRequest = {}
): void => {
  // `res.sendFile` answers a conditional request itself, once it has found the file.
  const { headers } = tileCaching(chartTileVersion(provider), request);
  if (!provider._filePath) {
    res.sendStatus(404);
    return;
  }
  // The chart folder as root: send() then refuses `..` and checks for dotfiles only below it,
  // so a folder under ~/.signalk is served on Express 5 too.
  res.sendFile(
    tileFileName(provider, z, x, y),
    { root: provider._filePath, headers },
    (err?: Error) => {
      if (!err) {
        return;
      }
      const { code, status } = err as NodeJS.ErrnoException & { status?: unknown };
      if (res.headersSent || code === 'ECONNABORTED') {
        res.destroy();
        return;
      }
      if (MISSING_FILE_CODES.has(code ?? '')) {
        res.sendStatus(404);
      } else {
        res.sendStatus(typeof status === 'number' && status >= 400 && status < 600 ? status : 500);
      }
    }
  );
};

const serveOnlineTile = async (
  res: Response,
  proxy: OnlineTileProxy,
  /** Where the tiles are kept; null passes them through without keeping them. */
  catalogId: string | null,
  source: OnlineTileSource,
  z: number,
  x: number,
  y: number
): Promise<void> => {
  try {
    const data = catalogId
      ? await proxy.getTile(catalogId, source, z, x, y)
      : await proxy.streamTile(source, z, x, y);
    const contentType = data ? tileImageType(data) : null;
    if (!data || !contentType) {
      res.sendStatus(404);
      return;
    }
    // Short, so a plotter picks up a refreshed tile; the plugin keeps the copy.
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=86400' });
    res.end(data);
  } catch (err) {
    console.error(
      `Online tile ${catalogId ?? 'streamed'}/${String(z)}/${String(x)}/${String(y)} failed:`,
      err
    );
    res.sendStatus(500);
  }
};

const serveMaskedTile = async (
  res: Response,
  tiles: MaskedTiles,
  catalogId: string,
  source: OnlineTileSource,
  mask: ChartMask,
  z: number,
  x: number,
  y: number
): Promise<void> => {
  try {
    const tile = await tiles.getTile(catalogId, source, mask, z, x, y);
    const contentType = tile ? tileImageType(tile.data) : null;
    if (!tile || !contentType) {
      res.sendStatus(404);
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': tile.provisional ? 'no-store' : 'public, max-age=86400'
    });
    res.end(tile.data);
  } catch (err) {
    console.error(
      `Masked tile ${catalogId}/${mask}/${String(z)}/${String(x)}/${String(y)} failed:`,
      err
    );
    res.sendStatus(500);
  }
};

/**
 * An MBTiles vector chart's tile as served: the stored one, or a gzipped one
 * synthesized in place of a coverage hole or a stored blank tile; without
 * headers when synthesized.
 */
const mbtilesVectorTile = (
  handle: MBTilesReader,
  z: number,
  x: number,
  y: number
): { data: Buffer; headers?: Record<string, string> } | null => {
  const stored = handle.getTile(z, x, y);
  // Combined NOAA chart sets have spatially varying max zoom (each IHO band
  // tiled to its own zoom range), so clients legitimately request tiles in
  // coverage holes the advertised zoom range implies should exist: the
  // nearest ancestor is re-sliced instead. A stored cell-edge tile whose
  // features all sit outside its visible extent renders blank and would mask
  // lower-band content, so it is replaced too.
  const synthesized = stored
    ? getBlankTileReplacement(handle, z, x, y, stored.data)
    : getOverzoomedTile(handle, z, x, y);
  return synthesized ? { data: synthesized } : stored;
};

// Exported for tests (the Express route registration is not separately
// constructible without a full server).
export const serveTileFromMbtiles = (
  res: Response,
  provider: ChartProvider,
  z: number,
  x: number,
  y: number,
  request: TileRequest = {}
): void => {
  try {
    const caching = tileCaching(chartTileVersion(provider), request);
    if (provider.format === 'pbf' && provider._mbtilesHandle) {
      const tile = mbtilesVectorTile(provider._mbtilesHandle, z, x, y);
      if (!tile) {
        res.sendStatus(404);
        return;
      }
      sendTile(
        res,
        caching,
        tile.headers ?? { 'Content-Type': 'application/x-protobuf', 'Content-Encoding': 'gzip' },
        tile.data
      );
      return;
    }
    const result = provider._mbtilesHandle?.getTile(z, x, y) ?? null;

    if (!result) {
      if (provider._mbtilesHandle) {
        // Raster exports skip whole zoom levels or leave ragged edges per
        // level; fill the hole from the stored tiles above and below it.
        void getRasterOverzoomedTile(provider._mbtilesHandle, z, x, y).then((synthesized) => {
          if (!synthesized) {
            res.sendStatus(404);
            return;
          }
          sendTile(res, caching, { 'Content-Type': synthesized.contentType }, synthesized.data);
        });
        return;
      }
      res.sendStatus(404);
    } else {
      sendTile(res, caching, result.headers, result.data);
    }
  } catch (err) {
    console.error(`Error fetching tile ${provider.identifier}/${z}/${x}/${y}:`, err);
    res.sendStatus(500);
  }
};

/**
 * The chart-metadata view of a PMTiles archive. `readOnly` tells the
 * management UI not to offer editing, since only MBTiles metadata can be
 * rewritten in place.
 */
export const pmtilesMetadataView = (reader: PMTilesReader): Record<string, unknown> => {
  const { header, metadata, format } = reader;
  const view: Record<string, unknown> = { ...metadata };
  delete view.vector_layers;
  delete view.tilestats;
  delete view.strategies;
  delete view.generator_options;
  return {
    ...view,
    format,
    bounds: pmtilesBounds(header, metadata),
    center: `${header.centerLon},${header.centerLat},${header.centerZoom}`,
    minzoom: header.minZoom,
    maxzoom: header.maxZoom,
    // The header records 0 when the writer did not count its tiles.
    ...(header.numAddressedTiles > 0 ? { tileCount: header.numAddressedTiles } : {}),
    readOnly: true
  };
};

// Exported for tests, like serveTileFromMbtiles.
export const serveTileFromPmtiles = async (
  res: Response,
  provider: ChartProvider,
  z: number,
  x: number,
  y: number,
  request: TileRequest = {}
): Promise<void> => {
  try {
    const caching = tileCaching(chartTileVersion(provider), request);
    const result = (await provider._pmtilesHandle?.getTile(z, x, y)) ?? null;
    if (!result) {
      res.sendStatus(404);
      return;
    }
    sendTile(res, caching, result.headers, result.data);
  } catch (err) {
    console.error(`Error fetching tile ${provider.identifier}/${z}/${x}/${y}:`, err);
    if (!res.headersSent) {
      res.sendStatus(500);
    }
  }
};

/**
 * A local chart's tile body as the tile route serves it, for peer plugins;
 * null where there is none. Online charts' tiles come over the internet and
 * are not read here.
 */
export const readLocalTile = async (
  provider: ChartProvider,
  z: number,
  x: number,
  y: number
): Promise<Uint8Array | null> => {
  if (![z, x, y].every((n) => Number.isInteger(n) && n >= 0)) {
    return null;
  }
  switch (provider._fileFormat) {
    case 'mbtiles': {
      const handle = provider._mbtilesHandle;
      if (!handle) {
        return null;
      }
      if (provider.format === 'pbf') {
        return mbtilesVectorTile(handle, z, x, y)?.data ?? null;
      }
      return (
        handle.getTile(z, x, y)?.data ??
        (await getRasterOverzoomedTile(handle, z, x, y))?.data ??
        null
      );
    }
    case 'pmtiles':
      return (await provider._pmtilesHandle?.getTile(z, x, y))?.data ?? null;
    case 'directory': {
      const file = tileFilePath(provider, z, x, y);
      try {
        return file ? await fs.promises.readFile(file) : null;
      } catch (err) {
        if (MISSING_FILE_CODES.has((err as NodeJS.ErrnoException).code ?? '')) {
          return null;
        }
        throw err;
      }
    }
    default:
      return null;
  }
};

/** The chart as `ChartTiles.charts` lists it. */
const chartTilesChart = (id: string, provider: ChartProvider): ChartTilesChart => ({
  id,
  name: provider.name,
  type: provider.type,
  format: provider.format,
  ...(provider.bounds !== undefined ? { bounds: [...provider.bounds] } : {}),
  ...(provider.minzoom !== undefined ? { minzoom: provider.minzoom } : {}),
  ...(provider.maxzoom !== undefined ? { maxzoom: provider.maxzoom } : {}),
  ...(provider.coverage !== undefined ? { coverage: structuredClone(provider.coverage) } : {}),
  ...(provider._openDataSet !== undefined ? { openDataSet: provider._openDataSet } : {}),
  ...(provider._revision !== undefined ? { revision: provider._revision } : {})
});

/** The `chartTiles` offer over the charts served at the time of each read. */
export const chartTilesOf = (charts: () => Record<string, ChartProvider>): ChartTiles => ({
  getTile: (chartId, z, x, y) => {
    const provider = Object.hasOwn(charts(), chartId) ? charts()[chartId] : undefined;
    return provider && hasTiles(provider)
      ? readLocalTile(provider, z, x, y)
      : Promise.resolve(undefined);
  },
  charts: () =>
    Object.entries(charts())
      .filter(([, provider]) => hasTiles(provider))
      .map(([id, provider]) => chartTilesChart(id, provider))
});

export default pluginConstructor;
