/**
 * Downloads the Open Data Charts of the area another plugin asks for around
 * the vessel, beside the ENC cells `enc-area-request.ts` downloads for the
 * same request: the units that reach the area are added to one MBTiles set,
 * which is built like any other, so its chart is served and its tiles are
 * offered to that plugin. Nothing is downloaded unless the user turned on
 * `odcAreaDownloads` and confirmed in the tab that these charts are not for
 * navigation.
 */

import {
  AREA_RETRY_MS,
  BUSY_RETRY_MS,
  INDEX_RETRY_MS,
  readSetId,
  validBbox,
  writeSetId,
  type EncAreaRequestResult
} from '../enc-area-request.js';
import { bboxesMeet } from '../enc-area.js';
import type { OpenDataIndex } from './index-schema.js';
import type { OpenDataSet, OpenDataSetStatus, OpenDataSetStore } from './sets.js';

/** Not the ENC set's name: a chart's identifier comes from its file name. */
export const OPEN_DATA_AREA_SET_NAME = 'Open Data Charts around the vessel';
/** A unit is a z9 tile, about 40 to 80 km wide: more than 3 × 3 is not an area around a vessel. */
export const MAX_OPEN_DATA_AREA_UNITS = 9;

/** The part of `OpenDataCharts` this module uses. */
export interface OpenDataAreaCharts {
  index: { index: () => Pick<OpenDataIndex, 'units'> | null; refresh: () => Promise<void> };
  sets: Pick<OpenDataSetStore, 'acknowledged' | 'get' | 'create' | 'save'>;
  isBusy: (id: string) => boolean;
  decorate: (set: OpenDataSet) => { status: OpenDataSetStatus };
  startBuild: (set: OpenDataSet) => void;
}

export interface OpenDataAreaDeps {
  /** The user's consent, `odcAreaDownloads`. */
  enabled: () => boolean;
  /** Null while the plugin is not running. */
  charts: () => OpenDataAreaCharts | null;
  /** Whether background downloads may run now; else why not. */
  mayDownload: () => true | string;
  /** Where the area set's id is kept, asked for only when a request comes. */
  stateFile: () => string;
  now: () => number;
  log: (message: string) => void;
}

/** Answers null while the user has not turned the downloads on. */
export type OpenDataAreaRequest = (bbox: unknown, requester: string) => EncAreaRequestResult | null;

export function createOpenDataAreaRequest(deps: OpenDataAreaDeps): OpenDataAreaRequest {
  let lastStart = -Infinity;

  const areaSet = (charts: OpenDataAreaCharts): OpenDataSet => {
    const stateFile = deps.stateFile();
    const kept = readSetId(stateFile);
    const set = kept === null ? null : charts.sets.get(kept);
    if (set) {
      return set;
    }
    const created = charts.sets.create(OPEN_DATA_AREA_SET_NAME);
    writeSetId(stateFile, created.id);
    return created;
  };

  const later = (reason: string, retryAfterMs: number, setId?: string): EncAreaRequestResult => ({
    accepted: true,
    started: false,
    reason,
    ...(setId === undefined ? {} : { setId }),
    retryAfterMs
  });

  const request = (bbox: unknown, requester: string): EncAreaRequestResult => {
    const charts = deps.charts();
    if (!charts) {
      return { accepted: false, started: false, reason: 'the plugin is not running' };
    }
    if (!validBbox(bbox)) {
      return { accepted: false, started: false, reason: 'not an area: [west, south, east, north]' };
    }
    if (!charts.sets.acknowledged()) {
      return {
        accepted: false,
        started: false,
        reason: 'confirm once in the Open Data Charts tab that these charts are not for navigation',
        retryAfterMs: BUSY_RETRY_MS
      };
    }
    const allowed = deps.mayDownload();
    const index = charts.index.index();
    if (!index) {
      if (allowed === true) {
        void charts.index.refresh();
      }
      return later(
        allowed === true
          ? 'the index is not loaded yet; ask again'
          : `the index is not loaded yet, and is not downloaded while ${allowed}; ask again`,
        INDEX_RETRY_MS
      );
    }
    const units = index.units.filter((u) => bboxesMeet(u.bbox, bbox)).map((u) => u.id);
    if (units.length === 0) {
      return { accepted: true, started: false, reason: 'none covers the area' };
    }
    if (units.length > MAX_OPEN_DATA_AREA_UNITS) {
      return {
        accepted: false,
        started: false,
        reason: `the area takes ${String(units.length)} units, more than ${String(MAX_OPEN_DATA_AREA_UNITS)}: ask for a smaller one`
      };
    }
    let set = areaSet(charts);
    if (charts.isBusy(set.id)) {
      return later('the area is being downloaded', BUSY_RETRY_MS, set.id);
    }
    const added = units.filter((id) => !set.unitIds.includes(id));
    if (added.length > 0) {
      set = {
        ...set,
        unitIds: [...set.unitIds, ...added],
        updatedAt: new Date(deps.now()).toISOString()
      };
      charts.sets.save(set);
      // Neither the area, which is where the vessel is, nor more of a peer's string than a line.
      deps.log(
        `${JSON.stringify(requester.slice(0, 100))} asked for the charts around the vessel: added ${String(added.length)} unit(s) to "${set.name}"`
      );
    } else {
      const { status } = charts.decorate(set);
      // A newer version alone starts nothing: it comes with the next unit added, or when the
      // user updates the set.
      if (status === 'up_to_date' || status === 'update_available') {
        return { accepted: true, started: false, reason: 'the area is downloaded', setId: set.id };
      }
      const since = deps.now() - lastStart;
      if (since < AREA_RETRY_MS) {
        return later(
          'the area was downloaded a moment ago and is not ready; ask again later',
          AREA_RETRY_MS - since,
          set.id
        );
      }
    }
    if (allowed !== true) {
      return later(
        `the area is downloaded once the internet connection allows: ${allowed}`,
        BUSY_RETRY_MS,
        set.id
      );
    }
    lastStart = deps.now();
    charts.startBuild(set);
    // Asked again later, so a download that fails is started again without the vessel moving on.
    return {
      accepted: true,
      started: true,
      reason: 'downloading the area',
      setId: set.id,
      retryAfterMs: AREA_RETRY_MS
    };
  };

  return (bbox, requester) => {
    if (!deps.enabled()) {
      return null;
    }
    try {
      return request(bbox, requester);
    } catch (error) {
      // As on a full disk. The ENC download asked for beside it may be running already, and
      // its answer must still reach the peer.
      return {
        accepted: false,
        started: false,
        reason: error instanceof Error ? error.message : String(error),
        retryAfterMs: BUSY_RETRY_MS
      };
    }
  };
}

/**
 * One answer for a request both sources were asked. `started` and `setId` stay the ENC's:
 * a peer reads them as S-57 cells on their way into the ENC store.
 */
export function joinAreaAnswers(
  enc: EncAreaRequestResult,
  openData: EncAreaRequestResult | null
): EncAreaRequestResult {
  if (!openData) {
    return enc;
  }
  const retries = [enc.retryAfterMs, openData.retryAfterMs].filter((ms) => ms !== undefined);
  return {
    ...enc,
    accepted: enc.accepted || openData.accepted,
    reason: `${enc.reason}; Open Data Charts: ${openData.reason}`,
    ...(retries.length === 0 ? {} : { retryAfterMs: Math.min(...retries) })
  };
}
