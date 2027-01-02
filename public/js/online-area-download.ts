/**
 * "Offline area" dialog for online charts kept offline: show the chart on a
 * map, take the visible part of the map or a shape drawn on it as the area,
 * pick zoom levels, and have the server fetch and keep every tile in it. A chart whose provider
 * allows no area downloads gets the same dialog with only its kept tiles.
 */

const AREA_API_BASE = '/plugins/signalk-charts-provider-simple';
const AREA_TILE_BASE = '/signalk/v1/api/resources/charts';
/** Matches MAX_AREA_TILES on the server, which has the final say. */
const AREA_MAX_TILES = 250_000;
const AREA_MAX_LAT = 85.0511287798066;

type AreaBbox = [number, number, number, number];

interface AreaJob {
  id: string;
  chartId: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  total: number;
  done: number;
  fetched: number;
  failed: number;
  error?: string;
}

interface AreaDialogState {
  chartId: string;
  minzoom: number;
  maxzoom: number;
  /** The most tiles one download of this chart may fetch. */
  maxTiles: number;
  /** How fast the provider lets a download fetch, when it sets a pace. */
  requestsPerSecond: number | null;
  /** Null for a chart whose provider allows no area downloads. */
  map: L.Map | null;
  /** The shape to download instead of the visible part of the map. */
  drawing: AreaDrawing | null;
  /** What the server makes of the drawn shape; null until it has answered. */
  drawn: DrawnArea | null;
  /** Counts questions about the drawn shape, so an overtaken answer is dropped. */
  drawnRequest: number;
  poll: ReturnType<typeof setInterval> | null;
  /** The download running now, if any. */
  jobId: string | null;
  /** The download on show, kept after it ends so its outcome stays visible. */
  shownJobId: string | null;
  /** What a tile of this chart takes on the server's disk, and what a download may fill there. */
  space: { tileBytes: number; usableBytes: number } | null;
  /** Where the kept tiles are drawn on the map. */
  keptLayer: L.LayerGroup | null;
  keptTimer: ReturnType<typeof setTimeout> | null;
  keptTiles: number;
  /** Counts coverage requests, so an answer overtaken by a newer one is dropped. */
  keptRequest: number;
  /** Counts statistics requests, so an older answer cannot hide the export button again. */
  keptStatsRequest: number;
  polls: number;
}

interface DrawnArea {
  /** Null when the shape touches more than one download may fetch. */
  tiles: number | null;
  /** Why the shape is no area. */
  error?: string;
}

interface KeptCoverage {
  zoom: number;
  cellZoom: number;
  /** [x, y, pinned, browsed] per cell, in XYZ at cellZoom. */
  cells: [number, number, number, number][];
}

let areaDialog: AreaDialogState | null = null;

function areaEscape(str: string): string {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function areaLonToX(lon: number, z: number): number {
  const n = 2 ** z;
  return Math.min(n - 1, Math.max(0, Math.floor(((lon + 180) / 360) * n)));
}

function areaLatToY(lat: number, z: number): number {
  const n = 2 ** z;
  const r = (Math.max(-AREA_MAX_LAT, Math.min(AREA_MAX_LAT, lat)) * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  return Math.min(n - 1, Math.max(0, y));
}

/** Same count as the server's countAreaTiles. */
function areaTileCount(bbox: AreaBbox, minzoom: number, maxzoom: number): number {
  const [west, south, east, north] = bbox;
  let total = 0;
  for (let z = minzoom; z <= maxzoom; z++) {
    const rows = areaLatToY(south, z) - areaLatToY(north, z) + 1;
    const from = areaLonToX(west, z);
    const to = areaLonToX(east, z);
    // Matches the server: an antimeridian area whose halves meet spans the row once.
    const cols = west <= east ? to - from + 1 : to >= from ? 2 ** z : 2 ** z - from + to + 1;
    total += rows * cols;
  }
  return total;
}

function wrapLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/** The visible part of the map as an area, wrapped onto -180..180. */
function areaFromMap(map: L.Map): AreaBbox {
  const b = map.getBounds();
  const south = Math.max(-AREA_MAX_LAT, b.getSouth());
  const north = Math.min(AREA_MAX_LAT, b.getNorth());
  if (b.getEast() - b.getWest() >= 360) {
    return [-180, south, 180, north];
  }
  const east = wrapLon(b.getEast());
  // An east edge on the date line is 180, not -180, or the area would read
  // as crossing it.
  return [wrapLon(b.getWest()), south, east === -180 ? 180 : east, north];
}

function areaFormatDuration(seconds: number): string {
  if (seconds < 90) {
    const n = Math.max(1, Math.ceil(seconds));
    return n === 1 ? '1 second' : `${String(n)} seconds`;
  }
  if (seconds < 90 * 60) {
    return `${String(Math.ceil(seconds / 60))} minutes`;
  }
  return `${(seconds / 3600).toFixed(1)} hours`;
}

function areaFormatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${String(Math.round(bytes / 1024))} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function areaEl(id: string): HTMLElement | null {
  return document.getElementById(id);
}

function zoomOptions(from: number, to: number, selected: number): string {
  let html = '';
  for (let z = from; z <= to; z++) {
    html += `<option value="${String(z)}" ${z === selected ? 'selected' : ''}>${String(z)}</option>`;
  }
  return html;
}

function selectedZooms(): { from: number; to: number } {
  const from = Number((areaEl('areaZoomFrom') as HTMLSelectElement | null)?.value ?? 0);
  const to = Number((areaEl('areaZoomTo') as HTMLSelectElement | null)?.value ?? 0);
  return { from, to };
}

/**
 * What the tiles take on the server's disk. Tiles kept already need nothing
 * more, which only the server counts, so a tight disk warns here and the
 * server decides.
 */
function areaSpace(count: number, space: AreaDialogState['space']): { text: string; full: boolean } {
  if (!space) {
    return { text: '.', full: false };
  }
  const bytes = count * space.tileBytes;
  const size = `, up to about ${areaFormatBytes(bytes)}.`;
  return bytes > space.usableBytes
    ? {
        text: `${size} The server's disk has room for ${areaFormatBytes(space.usableBytes)}, so this fits only if enough of it is kept already.`,
        full: true
      }
    : { text: size, full: false };
}

function updateAreaEstimate(): void {
  if (!areaDialog?.map) {
    return;
  }
  const { from, to } = selectedZooms();
  const estimate = areaEl('areaEstimate');
  const start = (areaEl('areaStart') as HTMLButtonElement | null);
  if (!estimate || !start) {
    return;
  }
  if (from > to) {
    estimate.textContent = 'The first zoom level must not be above the last.';
    start.disabled = true;
    return;
  }
  const { maxTiles, requestsPerSecond, drawing, drawn } = areaDialog;
  const shape = drawing !== null && drawing.state !== 'none';
  if (shape && (!drawn || drawn.error !== undefined)) {
    estimate.textContent = drawn?.error ?? '';
    estimate.classList.toggle('area-too-many', drawn !== null);
    start.disabled = true;
    return;
  }
  const count = shape
    ? (drawn?.tiles ?? Infinity)
    : areaTileCount(areaFromMap(areaDialog.map), from, to);
  const tooMany = count > maxTiles;
  const pace =
    requestsPerSecond === null
      ? ''
      : ` This provider asks for downloads to go slowly, so it takes about ${areaFormatDuration(count / requestsPerSecond)}.`;
  const { text: size, full } = areaSpace(count, areaDialog.space);
  const limit = `lower the last zoom level (at most ${maxTiles.toLocaleString()}).`;
  const tiles = count === 1 ? '1 tile' : `${count.toLocaleString()} tiles`;
  if (tooMany) {
    estimate.textContent = shape
      ? `Too many tiles in the drawn area. Draw a smaller one or ${limit}`
      : `${tiles}: too many. Zoom the map in or ${limit}`;
  } else {
    estimate.textContent = `${tiles} in the ${shape ? 'drawn' : 'visible'} area${size}${pace}`;
  }
  estimate.classList.toggle('area-too-many', tooMany || full);
  start.disabled = tooMany || areaDialog.jobId !== null;
}

/** Have the server check the drawn shape and count its tiles, as the download will. */
async function checkDrawnArea(): Promise<void> {
  const dialog = areaDialog;
  if (!dialog) {
    return;
  }
  const request = ++dialog.drawnRequest;
  const polygon = dialog.drawing?.ring() ?? null;
  const { from, to } = selectedZooms();
  dialog.drawn = null;
  updateAreaEstimate();
  if (!polygon || from > to) {
    return;
  }
  let drawn: DrawnArea;
  try {
    const res = await fetch(
      `${AREA_API_BASE}/online-charts/${encodeURIComponent(dialog.chartId)}/area-tiles`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ polygon, minzoom: from, maxzoom: to })
      }
    );
    const body = (await res.json()) as { tiles?: number | null; error?: string };
    drawn =
      res.ok && body.tiles !== undefined
        ? { tiles: body.tiles }
        : { tiles: null, error: body.error ?? `Could not check the area (HTTP ${String(res.status)})` };
  } catch {
    drawn = { tiles: null, error: 'Could not reach the server to check the area.' };
  }
  if (areaDialog === dialog && request === dialog.drawnRequest) {
    dialog.drawn = drawn;
    updateAreaEstimate();
  }
}

/** Shows what the next tap does and the buttons that go with it. */
function showDrawing(): void {
  const drawing = areaDialog?.drawing;
  const hint = areaEl('areaDrawHint');
  if (!drawing || !hint) {
    return;
  }
  const { state, corners } = drawing;
  hint.textContent =
    state === 'none'
      ? 'Area: the visible part of the map.'
      : state === 'done'
        ? 'Area: the shape on the map. Drag a corner to move it.'
        : corners < 3
          ? 'Tap the map to set the corners, at least three.'
          : 'Tap the first corner or Done to finish.';
  const show = (id: string, visible: boolean): void => {
    const button = areaEl(id);
    if (button) {
      button.hidden = !visible;
    }
  };
  show('areaDrawStart', state === 'none');
  show('areaDrawUndo', state === 'drawing' && corners > 0);
  show('areaDrawDone', state === 'drawing' && corners >= 3);
  show('areaDrawClear', state !== 'none');
}

function drawArea(action: 'start' | 'undo' | 'finish' | 'clear'): void {
  areaDialog?.drawing?.[action]();
}

function areaTileLon(x: number, z: number): number {
  return (x / 2 ** z) * 360 - 180;
}

function areaTileLat(y: number, z: number): number {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (Math.atan(Math.sinh(n)) * 180) / Math.PI;
}

function drawKeptCoverage(coverage: KeptCoverage): void {
  const dialog = areaDialog;
  if (!dialog?.map || !dialog.keptLayer) {
    return;
  }
  dialog.keptLayer.clearLayers();
  const perCell = 4 ** (coverage.zoom - coverage.cellZoom);
  const view = dialog.map.getBounds();
  for (const [x, y, pinned, browsed] of coverage.cells) {
    const west = areaTileLon(x, coverage.cellZoom);
    const east = areaTileLon(x + 1, coverage.cellZoom);
    const share = Math.min(1, (pinned + browsed) / perCell);
    // A map zoomed far out shows the world more than once.
    const first = Math.ceil((view.getWest() - east) / 360);
    const last = Math.floor((view.getEast() - west) / 360);
    for (let copy = first; copy <= last; copy++) {
      L.rectangle(
        [
          [areaTileLat(y + 1, coverage.cellZoom), west + copy * 360],
          [areaTileLat(y, coverage.cellZoom), east + copy * 360]
        ],
        {
          stroke: false,
          fillColor: pinned >= browsed ? '#2e7d32' : '#1565c0',
          fillOpacity: 0.15 + 0.45 * share,
          interactive: false
        }
      ).addTo(dialog.keptLayer);
    }
  }
}

async function refreshKeptCoverage(): Promise<void> {
  const dialog = areaDialog;
  if (!dialog?.map || !dialog.keptLayer) {
    return;
  }
  const show = (areaEl('areaShowKept') as HTMLInputElement | null)?.checked ?? false;
  const request = ++dialog.keptRequest;
  if (!show) {
    dialog.keptLayer.clearLayers();
    return;
  }
  const zoom = Number((areaEl('areaKeptZoom') as HTMLSelectElement | null)?.value ?? dialog.minzoom);
  const bbox = areaFromMap(dialog.map).map((v) => v.toFixed(6)).join(',');
  try {
    const res = await fetch(
      `${AREA_API_BASE}/online-charts/${encodeURIComponent(dialog.chartId)}/offline/coverage?zoom=${String(zoom)}&bbox=${bbox}`
    );
    if (!res.ok) {
      return;
    }
    const coverage = (await res.json()) as KeptCoverage;
    if (areaDialog === dialog && request === dialog.keptRequest) {
      drawKeptCoverage(coverage);
    }
  } catch {
    // The overlay is informational only.
  }
}

/** Redraw the kept tiles once the map has stopped moving. */
function queueKeptCoverage(): void {
  const dialog = areaDialog;
  if (!dialog) {
    return;
  }
  if (dialog.keptTimer) {
    clearTimeout(dialog.keptTimer);
  }
  dialog.keptTimer = setTimeout(() => {
    dialog.keptTimer = null;
    void refreshKeptCoverage();
  }, 250);
}

function shownTilesKept(): void {
  queueKeptCoverage();
  // The first kept tiles make an export possible. Later counts can wait: each reads the whole tile file.
  if (areaDialog?.keptTiles === 0) {
    void refreshKeptStats();
  }
}

/** Only users who may download are told the free space; for others the estimate leaves it out. */
async function refreshAreaSpace(dialog: AreaDialogState): Promise<void> {
  let space: AreaDialogState['space'] = null;
  try {
    const res = await fetch(
      `${AREA_API_BASE}/online-charts/${encodeURIComponent(dialog.chartId)}/offline/space`
    );
    if (res.ok) {
      const { tileBytes, usableBytes } = (await res.json()) as {
        tileBytes?: number;
        usableBytes?: number | null;
      };
      // A server that does not report the space leaves the size out of the estimate.
      space =
        typeof tileBytes === 'number' && typeof usableBytes === 'number'
          ? { tileBytes, usableBytes }
          : null;
    }
  } catch {
    // Without it the estimate shows no size.
  }
  if (areaDialog === dialog) {
    dialog.space = space;
    updateAreaEstimate();
  }
}

async function refreshKeptStats(): Promise<void> {
  const dialog = areaDialog;
  if (!dialog) {
    return;
  }
  const request = ++dialog.keptStatsRequest;
  const el = areaEl('areaKept');
  try {
    const res = await fetch(
      `${AREA_API_BASE}/online-charts/${encodeURIComponent(dialog.chartId)}/offline`
    );
    if (!res.ok || !el) {
      return;
    }
    const { tiles, bytes, exportable } = (await res.json()) as {
      tiles: number;
      bytes: number;
      exportable: boolean;
    };
    if (areaDialog !== dialog || request !== dialog.keptStatsRequest) {
      return;
    }
    dialog.keptTiles = tiles;
    void refreshAreaSpace(dialog);
    el.textContent =
      tiles > 0
        ? `Kept on the server: ${tiles.toLocaleString()} tiles (${areaFormatBytes(bytes)}).`
        : 'No tiles kept on the server yet.';
    const exportButton = (areaEl('areaExport') as HTMLButtonElement | null);
    if (exportButton) {
      exportButton.hidden = !exportable || tiles === 0;
    }
    const clear = (areaEl('areaClear') as HTMLButtonElement | null);
    if (clear) {
      clear.disabled = tiles === 0 || dialog.jobId !== null;
    }
  } catch {
    // The stats line is informational only.
  }
}

function showAreaJob(job: AreaJob | null): void {
  const progress = areaEl('areaProgress');
  const cancel = (areaEl('areaCancel') as HTMLButtonElement | null);
  if (!progress || !cancel || !areaDialog) {
    return;
  }
  if (!job) {
    progress.innerHTML = '';
    cancel.hidden = true;
    return;
  }
  const pct = job.total > 0 ? Math.floor((job.done / job.total) * 100) : 100;
  const label =
    job.status === 'running'
      ? `Downloading: ${job.done.toLocaleString()} of ${job.total.toLocaleString()} tiles`
      : job.status === 'completed'
        ? `Done: ${job.fetched.toLocaleString()} tiles downloaded, the rest were already kept`
        : job.status === 'cancelled'
          ? 'Stopped'
          : (job.error ?? 'Failed');
  const failed =
    job.failed > 0 ? ` <span class="area-failed">${job.failed.toLocaleString()} failed</span>` : '';
  progress.innerHTML = `
    <div class="area-progress-bar"><div style="width: ${String(pct)}%"></div></div>
    <div class="area-progress-label">${areaEscape(label)}${failed}</div>`;
  cancel.hidden = job.status !== 'running';
}

async function pollAreaJob(): Promise<void> {
  const dialog = areaDialog;
  if (!dialog) {
    return;
  }
  try {
    const res = await fetch(`${AREA_API_BASE}/online-area-downloads`);
    if (!res.ok) {
      return;
    }
    const { jobs } = (await res.json()) as { jobs: AreaJob[] };
    if (areaDialog !== dialog) {
      return;
    }
    const mine = jobs.filter((j) => j.chartId === dialog.chartId);
    const job =
      mine.find((j) => j.status === 'running') ??
      mine.find((j) => j.id === dialog.shownJobId) ??
      null;
    showAreaJob(job);
    const wasRunning = dialog.jobId !== null;
    dialog.shownJobId = job?.id ?? null;
    dialog.jobId = job?.status === 'running' ? job.id : null;
    if (dialog.jobId === null && dialog.poll) {
      clearInterval(dialog.poll);
      dialog.poll = null;
    }
    if (wasRunning && dialog.jobId === null) {
      void refreshKeptStats();
      void refreshKeptCoverage();
    } else if (dialog.jobId !== null && ++dialog.polls % 5 === 0) {
      void refreshKeptCoverage();
    }
    updateAreaEstimate();
  } catch {
    // Try again on the next tick.
  }
}

function startAreaPolling(): void {
  if (areaDialog && !areaDialog.poll) {
    areaDialog.poll = setInterval(() => void pollAreaJob(), 1000);
  }
}

async function startAreaDownload(): Promise<void> {
  const dialog = areaDialog;
  if (!dialog?.map) {
    return;
  }
  const { from, to } = selectedZooms();
  const polygon = dialog.drawing?.ring();
  const area = polygon ? { polygon } : { bbox: areaFromMap(dialog.map) };
  let res: Response;
  try {
    res = await fetch(
      `${AREA_API_BASE}/online-charts/${encodeURIComponent(dialog.chartId)}/area-download`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...area, minzoom: from, maxzoom: to })
      }
    );
  } catch {
    alert('Could not reach the server to start the download.');
    return;
  }
  const body = (await res.json().catch(() => ({}))) as { job?: AreaJob; error?: string };
  if (!res.ok || !body.job) {
    alert(body.error ?? `Could not start the download (HTTP ${String(res.status)})`);
    return;
  }
  // The job runs on the server whether or not the dialog is still open.
  if (areaDialog !== dialog) {
    return;
  }
  dialog.jobId = body.job.id;
  dialog.shownJobId = body.job.id;
  showAreaJob(body.job);
  updateAreaEstimate();
  startAreaPolling();
}

async function cancelAreaDownload(): Promise<void> {
  if (!areaDialog?.jobId) {
    return;
  }
  try {
    await fetch(
      `${AREA_API_BASE}/online-area-downloads/${encodeURIComponent(areaDialog.jobId)}`,
      { method: 'DELETE' }
    );
  } catch {
    // The next poll shows whether it stopped.
  }
  void pollAreaJob();
}

async function clearKeptTiles(): Promise<void> {
  if (!areaDialog || !confirm('Delete every tile of this chart kept on the server?')) {
    return;
  }
  let res: Response;
  try {
    res = await fetch(
      `${AREA_API_BASE}/online-charts/${encodeURIComponent(areaDialog.chartId)}/offline`,
      { method: 'DELETE' }
    );
  } catch {
    alert('Could not reach the server to delete the kept tiles.');
    return;
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    alert(body.error ?? `Could not delete the kept tiles (HTTP ${String(res.status)})`);
  }
  void refreshKeptStats();
  void refreshKeptCoverage();
}

interface AreaExportJob {
  id: string;
  status: 'building' | 'ready' | 'failed';
  fileName: string;
  tiles: number;
  bytes: number;
  error?: string;
}

async function prepareExport(
  dialog: AreaDialogState,
  map: L.Map,
  show: (text: string) => void
): Promise<AreaExportJob | null> {
  const { from, to } = selectedZooms();
  let res = await fetch(
    `${AREA_API_BASE}/online-charts/${encodeURIComponent(dialog.chartId)}/export`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bbox: areaFromMap(map), minzoom: from, maxzoom: to })
    }
  );
  for (;;) {
    const body = (await res.json().catch(() => ({}))) as { job?: AreaExportJob; error?: string };
    if (!res.ok || !body.job) {
      throw new Error(body.error ?? `Could not export the area (HTTP ${String(res.status)})`);
    }
    const { job } = body;
    if (job.status === 'failed') {
      throw new Error(job.error ?? 'Could not export the area');
    }
    if (job.status === 'ready') {
      return job;
    }
    show(`Preparing ${job.tiles.toLocaleString()} tiles (${areaFormatBytes(job.bytes)})…`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (areaDialog !== dialog) {
      return null;
    }
    res = await fetch(`${AREA_API_BASE}/online-exports/${encodeURIComponent(job.id)}`);
  }
}

async function exportArea(): Promise<void> {
  const dialog = areaDialog;
  const button = (areaEl('areaExport') as HTMLButtonElement | null);
  const status = areaEl('areaExportStatus');
  if (!dialog?.map || !button || !status) {
    return;
  }
  button.disabled = true;
  status.classList.remove('area-too-many');
  const { from, to } = selectedZooms();
  const wanted = areaTileCount(areaFromMap(dialog.map), from, to);
  try {
    const job = await prepareExport(dialog, dialog.map, (text) => {
      status.textContent = text;
    });
    // Closing the dialog means the file is no longer wanted.
    if (!job || areaDialog !== dialog) {
      return;
    }
    // Clear goes back from a drawn shape to the visible area.
    const how = dialog.drawing?.state === 'none' ? 'download it' : 'press Clear and download it';
    const missing =
      job.tiles < wanted
        ? ` The visible area has ${wanted.toLocaleString()} tiles; ${how} first to export all of them.`
        : '';
    status.textContent = `${job.tiles.toLocaleString()} kept tiles of the visible area exported as ${job.fileName}.${missing} Not for navigation.`;
    const link = document.createElement('a');
    link.href = `${AREA_API_BASE}/online-exports/${encodeURIComponent(job.id)}/file`;
    link.download = job.fileName;
    link.click();
  } catch (error) {
    status.textContent =
      error instanceof TypeError
        ? 'Could not reach the server to export the area.'
        : error instanceof Error
          ? error.message
          : String(error);
    status.classList.add('area-too-many');
  } finally {
    button.disabled = false;
  }
}

function closeAreaDialog(event?: Event): void {
  if (event && (event.target as HTMLElement).id !== 'areaModal') {
    return;
  }
  if (areaDialog) {
    if (areaDialog.poll) {
      clearInterval(areaDialog.poll);
    }
    if (areaDialog.keptTimer) {
      clearTimeout(areaDialog.keptTimer);
    }
    areaDialog.map?.remove();
    areaDialog = null;
  }
  document.getElementById('areaModal')?.remove();
}

async function showOfflineArea(
  chartId: string,
  name: string,
  minzoom: number | null,
  maxzoom: number | null,
  areaDownload: boolean,
  limits: AreaDownloadLimits,
  /** Other versions of the chart (such as Water only) share its kept tiles. */
  versions = false
): Promise<void> {
  closeAreaDialog();
  const lowest = minzoom ?? 0;
  const highest = Math.max(lowest, maxzoom ?? 18);
  if (!areaDownload) {
    showKeptTiles(chartId, name, lowest, highest);
    return;
  }
  document.body.insertAdjacentHTML(
    'beforeend',
    `
    <div class="delete-modal-overlay" id="areaModal" onclick="closeAreaDialog(event)">
      <div class="delete-modal area-modal" onclick="event.stopPropagation()">
        <div class="delete-modal-header">
          <h3>Offline area: ${areaEscape(name)}</h3>
        </div>
        <div class="delete-modal-body">
          <p class="area-help">Move and zoom the map to the area you want to have without internet, or draw it on the map. Everything in it is downloaded and kept on the server, and stays there until you delete it here or delete the chart: only tiles kept while browsing make room when the server's space for online charts is full.${versions ? ' The versions of this chart (such as Water only) share these tiles, so an area downloaded for one works for all of them.' : ''}</p>
          <div id="areaMap" class="area-map"></div>
          <div class="area-draw"><span id="areaDrawHint"></span>
            <button class="btn btn-sm btn-secondary" data-needs="readwrite" id="areaDrawStart" onclick="drawArea('start')">Draw area</button>
            <button class="btn btn-sm btn-secondary" id="areaDrawUndo" onclick="drawArea('undo')" hidden>Undo</button>
            <button class="btn btn-sm btn-primary" id="areaDrawDone" onclick="drawArea('finish')" hidden>Done</button>
            <button class="btn btn-sm btn-secondary" id="areaDrawClear" onclick="drawArea('clear')" hidden>Clear</button>
          </div>
          <div class="area-zooms">
            <label>From zoom <select id="areaZoomFrom">${zoomOptions(lowest, highest, lowest)}</select></label>
            <label>to <select id="areaZoomTo">${zoomOptions(lowest, highest, Math.min(highest, 14))}</select></label>
          </div>
          <div class="area-coverage">
            <label><input type="checkbox" id="areaShowKept" checked /> Show kept tiles at zoom
              <select id="areaKeptZoom">${zoomOptions(lowest, highest, Math.min(highest, 14))}</select></label>
            <span class="area-legend"><span class="area-swatch area-swatch-pinned"></span>Downloaded
              <span class="area-swatch area-swatch-browsed"></span>Kept while browsing</span>
          </div>
          <div id="areaEstimate" class="area-estimate"></div>
          <div id="areaProgress"></div>
          <div id="areaExportStatus" class="area-estimate"></div>
          <div class="area-kept"><span id="areaKept"></span>
            <button class="btn btn-sm btn-secondary" data-needs="readwrite" id="areaExport" onclick="exportArea()" title="Save the kept tiles of the visible area and the chosen zoom levels as an MBTiles file, for a chart plotter without internet. Not for navigation." hidden>Export as MBTiles</button>
            <button class="btn btn-sm btn-danger" data-needs="admin" id="areaClear" onclick="clearKeptTiles()" disabled>Delete kept tiles</button>
          </div>
        </div>
        <div class="delete-modal-actions">
          <button class="btn btn-secondary" onclick="closeAreaDialog()">Close</button>
          <button class="btn btn-danger" data-needs="readwrite" id="areaCancel" onclick="cancelAreaDownload()" hidden>Stop</button>
          <button class="btn btn-primary" data-needs="readwrite" id="areaStart" onclick="startAreaDownload()">Download area</button>
        </div>
      </div>
    </div>`
  );
  const mapEl = areaEl('areaMap');
  if (!mapEl || typeof L === 'undefined') {
    return;
  }
  // No worldCopyJump: it would move the map away from a shape drawn across the date line.
  const map = L.map(mapEl, { minZoom: 1 }).setView([20, 0], 2);
  // See enc-charts.ts: OSM blocks tiles sent without a referrer.
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 18,
    referrerPolicy: 'origin',
    attribution: '&copy; OpenStreetMap contributors'
  }).addTo(map);
  // Showing a tile keeps it, so the overlay is due again once they have arrived.
  L.tileLayer(`${AREA_TILE_BASE}/${encodeURIComponent(chartId)}/{z}/{x}/{y}`, {
    maxZoom: 18
  })
    .on('load', shownTilesKept)
    .addTo(map);
  areaDialog = {
    chartId,
    minzoom: lowest,
    maxzoom: highest,
    maxTiles: Math.min(AREA_MAX_TILES, limits.maxTiles ?? AREA_MAX_TILES),
    requestsPerSecond: limits.requestsPerSecond ?? null,
    map,
    drawing: null,
    drawn: null,
    drawnRequest: 0,
    poll: null,
    jobId: null,
    shownJobId: null,
    space: null,
    keptLayer: L.layerGroup().addTo(map),
    keptTimer: null,
    keptTiles: 0,
    keptRequest: 0,
    keptStatsRequest: 0,
    polls: 0
  };
  areaDialog.drawing = window.createAreaDrawing(map, () => {
    showDrawing();
    void checkDrawnArea();
  });
  showDrawing();
  map.on('moveend', updateAreaEstimate);
  map.on('moveend', queueKeptCoverage);
  areaEl('areaZoomFrom')?.addEventListener('change', () => void checkDrawnArea());
  areaEl('areaZoomTo')?.addEventListener('change', () => void checkDrawnArea());
  areaEl('areaShowKept')?.addEventListener('change', () => void refreshKeptCoverage());
  areaEl('areaKeptZoom')?.addEventListener('change', () => void refreshKeptCoverage());

  try {
    const res = await fetch(`${AREA_API_BASE}/vessel-position`);
    const { position } = (await res.json()) as {
      position: { latitude: number; longitude: number } | null;
    };
    if (position && areaDialog?.map === map) {
      map.setView([position.latitude, position.longitude], 9);
    }
  } catch {
    // Without a position the dialog starts on the whole world.
  }
  updateAreaEstimate();
  void refreshKeptStats();
  queueKeptCoverage();
  await pollAreaJob();
  if (areaDialog?.map === map && areaDialog.jobId !== null) {
    startAreaPolling();
  }
}

function showKeptTiles(chartId: string, name: string, minzoom: number, maxzoom: number): void {
  document.body.insertAdjacentHTML(
    'beforeend',
    `
    <div class="delete-modal-overlay" id="areaModal" onclick="closeAreaDialog(event)">
      <div class="delete-modal area-modal" onclick="event.stopPropagation()">
        <div class="delete-modal-header">
          <h3>Kept tiles: ${areaEscape(name)}</h3>
        </div>
        <div class="delete-modal-body">
          <p class="area-help">The server keeps every tile of this chart a chart plotter shows, so areas you have already looked at work without internet until the server's space for online charts is full and the oldest of them make room. Its provider does not allow downloading areas in advance.</p>
          <div class="area-kept"><span id="areaKept"></span>
            <button class="btn btn-sm btn-danger" data-needs="admin" id="areaClear" onclick="clearKeptTiles()" disabled>Delete kept tiles</button>
          </div>
        </div>
        <div class="delete-modal-actions">
          <button class="btn btn-secondary" onclick="closeAreaDialog()">Close</button>
        </div>
      </div>
    </div>`
  );
  areaDialog = {
    chartId,
    minzoom,
    maxzoom,
    maxTiles: 0,
    requestsPerSecond: null,
    map: null,
    drawing: null,
    drawn: null,
    drawnRequest: 0,
    poll: null,
    jobId: null,
    shownJobId: null,
    space: null,
    keptLayer: null,
    keptTimer: null,
    keptTiles: 0,
    keptRequest: 0,
    keptStatsRequest: 0,
    polls: 0
  };
  void refreshKeptStats();
}

window.showOfflineArea = showOfflineArea;
window.closeAreaDialog = closeAreaDialog;
window.startAreaDownload = startAreaDownload;
window.cancelAreaDownload = cancelAreaDownload;
window.clearKeptTiles = clearKeptTiles;
window.exportArea = exportArea;
window.drawArea = drawArea;
