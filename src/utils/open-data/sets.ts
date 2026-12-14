/**
 * Open Data Charts sets: a named selection of units. An MBTiles set
 * (`kind` 'mbtiles') is built into one MBTiles in the chart folder; an S-100
 * set ('s100') into one S-100 exchange set, `surfaceFolder`, holding the
 * units' S-101 cells (`cells` records each unit's version, `cellLists` its
 * cells with their display scales), with `depths` on, their
 * S-102 surfaces (`surfaces`, and `surfaceLists` the same way) and, with
 * `protectedAreas` on, their S-122 marine protected areas (`areas`,
 * `areaLists`). Each set is JSON under `<dataDir>/open-data-sets/`;
 * fields are only ever added, and a set written by a newer version keeps
 * the fields this one does not know when it is saved again.
 *
 * `built` and `overviews` record what the chart holds, so an update brings
 * in only the units whose version changed. With `terrain` on, the units'
 * terrain shading is built the same way into a second chart beside it,
 * `shadingFile`, whose units `shaded` records. An MBTiles set built by an
 * earlier version may still have an exchange set of S-102 surfaces beside its
 * chart; its next build takes it out, as S-100 data is the S-100 sets' now.
 */

import fs from 'fs';
import path from 'path';
import { isValidCatalogId, slugifyCatalogName } from '../custom-catalog-manager.js';
import { isWithinBase } from '../path-safety.js';
import type { ExchangeCell, ExchangeProduct } from './surfaces.js';
import type {
  OpenDataHillshade,
  OpenDataIndex,
  OpenDataOverview,
  OpenDataUnit
} from './index-schema.js';

export const OPEN_DATA_SET_SCHEMA_VERSION = 1;
export const DEFAULT_OPEN_DATA_FOLDER = 'Open Data Charts';
const SETS_DIR = 'open-data-sets';
const ACKNOWLEDGED_FILE = 'open-data-acknowledged.json';

export type OpenDataSetKind = 'mbtiles' | 's100';

export interface OpenDataSet {
  schemaVersion: number;
  /** Safe slug; the file stem and the API id. */
  id: string;
  name: string;
  kind: OpenDataSetKind;
  /** Chart-folder-relative folder the chart is built in. */
  folder: string;
  unitIds: string[];
  /** Unit id → version of the rows the chart holds. */
  built: Record<string, string>;
  /** Region id → version of the overview rows the chart holds. */
  overviews: Record<string, string>;
  /** Chart-folder-relative path of the built chart, or null before the first build. */
  chartFile: string | null;
  /** Build the terrain shading of the units that have one. */
  terrain: boolean;
  /** Unit id → version of the shading rows the shading chart holds. */
  shaded: Record<string, string>;
  /** Chart-folder-relative path of the shading chart, or null while there is none. */
  shadingFile: string | null;
  /** An S-100 set: put the S-102 depth surfaces of the units that have one in its exchange set. */
  depths: boolean;
  /** Unit id → version of the S-101 cells the exchange set holds. */
  cells: Record<string, string>;
  /** Unit id → the S-101 cells the exchange set holds of it, as the index listed them. */
  cellLists: Record<string, ExchangeCell[]>;
  /** Unit id → version of the S-102 surfaces the exchange set holds. */
  surfaces: Record<string, string>;
  /** Unit id → the S-102 surfaces the exchange set holds of it, as the index listed them. */
  surfaceLists: Record<string, ExchangeCell[]>;
  /** An S-100 set: put the S-122 marine protected areas of the units that have some in its exchange set. */
  protectedAreas: boolean;
  /** Unit id → version of the S-122 dataset the exchange set holds. */
  areas: Record<string, string>;
  /** Unit id → the S-122 datasets the exchange set holds of it, as the index listed them. */
  areaLists: Record<string, ExchangeCell[]>;
  /** Chart-folder-relative folder of the exchange set, or null while there is none. */
  surfaceFolder: string | null;
  createdAt: string;
  updatedAt: string;
  lastBuiltAt: string | null;
}

export type OpenDataSetStatus =
  'empty' | 'not_built' | 'changed' | 'update_available' | 'up_to_date';

export interface UnitUpdate {
  id: string;
  from: string;
  to: string;
  changes?: string;
}

export interface SetState {
  status: OpenDataSetStatus;
  updates: UnitUpdate[];
  /** Selected units the index does not list and the chart does not hold. */
  missing: string[];
}

export interface OverviewToAdd extends OpenDataOverview {
  region: string;
}

export interface ShadingToAdd extends OpenDataHillshade {
  id: string;
  version: string;
}

export interface ShadingPlan {
  /** No shading chart to update: build a new one. */
  fresh: boolean;
  add: ShadingToAdd[];
  remove: string[];
}

export interface SurfaceToAdd {
  product: ExchangeProduct;
  id: string;
  version: string;
  url: string;
  sha256: string;
  size: number;
  /** The datasets to take out of the unit's zip: its S-101 cells, S-102 surfaces or S-122 dataset. */
  cells?: ExchangeCell[];
}

export interface SurfacePlan {
  add: SurfaceToAdd[];
  remove: { product: ExchangeProduct; id: string }[];
  /** An exchange set this set wrote but never recorded is there to be brought in line. */
  clear?: boolean;
}

export interface SetPlan {
  /** No chart to update: build a new one from every selected unit. */
  fresh: boolean;
  /** Units whose rows go in: new to the chart, or at a new version. */
  add: OpenDataUnit[];
  /** Units whose rows go out first: changed, or no longer selected. */
  remove: string[];
  /** The overviews the chart should hold, or null when they stay as they are. */
  overviews: OverviewToAdd[] | null;
  missing: string[];
}

function unitsById(index: OpenDataIndex | null): Map<string, OpenDataUnit> {
  return new Map((index?.units ?? []).map((u) => [u.id, u]));
}

function sameKeys(a: readonly string[], b: Record<string, string>): boolean {
  const keys = Object.keys(b);
  return a.length === keys.length && a.every((id) => id in b);
}

/** The overviews a set needs: those of the regions its units are in. */
function wantedOverviews(set: OpenDataSet, index: OpenDataIndex): OverviewToAdd[] {
  const units = unitsById(index);
  const regions = new Set(
    set.unitIds.map((id) => units.get(id)?.region).filter((r) => r !== undefined)
  );
  const out: OverviewToAdd[] = [];
  for (const region of index.regions) {
    if (regions.has(region.id) && region.overview) {
      out.push({ ...region.overview, region: region.id });
    }
  }
  return out;
}

function overviewsDiffer(set: OpenDataSet, wanted: readonly OverviewToAdd[]): boolean {
  return (
    wanted.length !== Object.keys(set.overviews).length ||
    wanted.some((o) => set.overviews[o.region] !== o.version)
  );
}

/** Selected units the index does not list and the chart does not hold. */
function missingUnits(
  set: OpenDataSet,
  units: Map<string, OpenDataUnit>,
  chartExists: boolean
): string[] {
  return set.unitIds.filter((id) => !units.has(id) && !(chartExists && id in set.built));
}

/** Selected units the index lists with a shading, while the set wants terrain. */
function wantedShading(set: OpenDataSet, index: OpenDataIndex): ShadingToAdd[] {
  if (!set.terrain) {
    return [];
  }
  const units = unitsById(index);
  const out: ShadingToAdd[] = [];
  for (const id of set.unitIds) {
    const unit = units.get(id);
    if (unit?.hillshade) {
      out.push({ ...unit.hillshade, id, version: unit.version });
    }
  }
  return out;
}

export function planShading(
  set: OpenDataSet,
  index: OpenDataIndex,
  shadingExists: boolean
): ShadingPlan {
  const wanted = wantedShading(set, index);
  if (!shadingExists) {
    return { fresh: true, add: wanted, remove: [] };
  }
  const units = unitsById(index);
  const wantedIds = new Set(wanted.map((s) => s.id));
  const add = wanted.filter((s) => set.shaded[s.id] !== s.version);
  const remove = add.filter((s) => s.id in set.shaded).map((s) => s.id);
  for (const id of Object.keys(set.shaded)) {
    // Like the chart, a unit the index stopped listing keeps the rows it has.
    const unlisted = set.terrain && set.unitIds.includes(id) && !units.has(id);
    if (!wantedIds.has(id) && !unlisted) {
      remove.push(id);
    }
  }
  return { fresh: false, add, remove };
}

export function shadingHasWork(plan: ShadingPlan): boolean {
  return plan.add.length > 0 || plan.remove.length > 0;
}

/** The units the shading chart holds once `plan` is applied. */
export function afterShading(set: OpenDataSet, plan: ShadingPlan): Record<string, string> {
  const shaded: Record<string, string> = plan.fresh ? {} : { ...set.shaded };
  for (const id of plan.remove) {
    delete shaded[id];
  }
  for (const s of plan.add) {
    shaded[s.id] = s.version;
  }
  return shaded;
}

/** Unit id → version of what the exchange set holds of `product`. */
function heldOf(set: OpenDataSet, product: ExchangeProduct): Record<string, string> {
  return { 'S-101': set.cells, 'S-102': set.surfaces, 'S-122': set.areas }[product];
}

/** Whether the set wants `product`: S-100 sets want cells, surfaces with depths on, protected areas with them on. */
function wants(set: OpenDataSet, product: ExchangeProduct): boolean {
  return (
    set.kind === 's100' &&
    { 'S-101': true, 'S-102': set.depths, 'S-122': set.protectedAreas }[product]
  );
}

/** The selected units' files the index lists, of each product the set wants. */
function wantedSurfaces(set: OpenDataSet, index: OpenDataIndex): SurfaceToAdd[] {
  const units = unitsById(index);
  const out: SurfaceToAdd[] = [];
  for (const id of set.unitIds) {
    const unit = units.get(id);
    if (unit?.s101Cells && wants(set, 'S-101')) {
      out.push({ ...unit.s101Cells, product: 'S-101', id, version: unit.version });
    }
    if (unit?.s102Tiles && wants(set, 'S-102')) {
      const { surfaces, ...zip } = unit.s102Tiles;
      out.push({ ...zip, cells: surfaces, product: 'S-102', id, version: unit.version });
    }
    if (unit?.s122 && wants(set, 'S-122')) {
      const { datasets, ...zip } = unit.s122;
      out.push({ ...zip, cells: datasets, product: 'S-122', id, version: unit.version });
    }
  }
  return out;
}

const PRODUCTS: readonly ExchangeProduct[] = ['S-101', 'S-102', 'S-122'];

/** What the exchange set needs; each file is whole, so nothing is built anew. */
export function planSurfaces(
  set: OpenDataSet,
  index: OpenDataIndex,
  folderExists: boolean
): SurfacePlan {
  const wanted = wantedSurfaces(set, index);
  const units = unitsById(index);
  const add = wanted.filter(
    (s) => (folderExists ? heldOf(set, s.product) : {})[s.id] !== s.version
  );
  const remove: SurfacePlan['remove'] = [];
  for (const product of PRODUCTS) {
    const wantedIds = new Set(wanted.filter((s) => s.product === product).map((s) => s.id));
    for (const id of Object.keys(folderExists ? heldOf(set, product) : {})) {
      // Like the chart, a unit the index stopped listing keeps the file it has.
      const unlisted = wants(set, product) && set.unitIds.includes(id) && !units.has(id);
      if (!wantedIds.has(id) && !unlisted) {
        remove.push({ product, id });
      }
    }
  }
  return { add, remove };
}

export function surfacesHaveWork(plan: SurfacePlan): boolean {
  return plan.add.length > 0 || plan.remove.length > 0 || plan.clear === true;
}

/** What the exchange set holds once `plan` is applied. */
export function afterSurfaces(
  set: OpenDataSet,
  plan: SurfacePlan,
  folderExists: boolean
): Pick<OpenDataSet, 'cells' | 'cellLists' | 'surfaces' | 'surfaceLists' | 'areas' | 'areaLists'> {
  const held = {
    'S-101': folderExists ? { ...set.cells } : {},
    'S-102': folderExists ? { ...set.surfaces } : {},
    'S-122': folderExists ? { ...set.areas } : {}
  };
  const lists = {
    'S-101': folderExists ? { ...set.cellLists } : {},
    'S-102': folderExists ? { ...set.surfaceLists } : {},
    'S-122': folderExists ? { ...set.areaLists } : {}
  };
  for (const { product, id } of plan.remove) {
    delete held[product][id];
    delete lists[product][id];
  }
  for (const s of plan.add) {
    held[s.product][s.id] = s.version;
    if (s.cells) {
      lists[s.product][s.id] = s.cells;
    } else {
      delete lists[s.product][s.id];
    }
  }
  return {
    cells: held['S-101'],
    cellLists: lists['S-101'],
    surfaces: held['S-102'],
    surfaceLists: lists['S-102'],
    areas: held['S-122'],
    areaLists: lists['S-122']
  };
}

/** The state of an S-100 set, from its exchange set: there is no chart. */
function exchangeSetState(
  set: OpenDataSet,
  index: OpenDataIndex | null,
  folderExists: boolean
): SetState {
  const units = unitsById(index);
  // A unit's version is the one any product holds; a unit may have areas or a surface and no cell.
  const held = folderExists ? { ...set.areas, ...set.surfaces, ...set.cells } : {};
  const missing = index ? set.unitIds.filter((id) => !units.has(id) && !(id in held)) : [];
  const updates: UnitUpdate[] = [];
  for (const id of set.unitIds) {
    const unit = units.get(id);
    const from = held[id] as string | undefined;
    if (unit && from !== undefined && from !== unit.version) {
      updates.push({
        id,
        from,
        to: unit.version,
        ...(unit.changes ? { changes: unit.changes } : {})
      });
    }
  }
  let status: OpenDataSetStatus;
  const plan = index !== null ? planSurfaces(set, index, folderExists) : null;
  if (!folderExists) {
    status = set.unitIds.length === 0 ? 'empty' : 'not_built';
  } else if (plan === null || !surfacesHaveWork(plan)) {
    status = 'up_to_date';
  } else if (
    plan.add.some((s) => !(s.id in heldOf(set, s.product))) ||
    plan.remove.some((r) => !set.unitIds.includes(r.id) || !wants(set, r.product))
  ) {
    status = 'changed';
  } else {
    status = 'update_available';
  }
  return { status, updates, missing };
}

export function setState(
  set: OpenDataSet,
  index: OpenDataIndex | null,
  chartExists: boolean,
  shadingExists = false,
  surfacesExist = false
): SetState {
  if (set.kind === 's100') {
    return exchangeSetState(set, index, surfacesExist);
  }
  const units = unitsById(index);
  const missing = index ? missingUnits(set, units, chartExists) : [];
  const updates: UnitUpdate[] = [];
  for (const id of set.unitIds) {
    const unit = units.get(id);
    const from = set.built[id] as string | undefined;
    if (unit && from !== undefined && from !== unit.version) {
      updates.push({
        id,
        from,
        to: unit.version,
        ...(unit.changes ? { changes: unit.changes } : {})
      });
    }
  }
  let status: OpenDataSetStatus;
  if (!chartExists) {
    status = set.unitIds.length === 0 ? 'empty' : 'not_built';
  } else if (!sameKeys(set.unitIds, set.built)) {
    status = 'changed';
  } else if (
    updates.length > 0 ||
    (index !== null && overviewsDiffer(set, wantedOverviews(set, index)))
  ) {
    status = 'update_available';
  } else if (index !== null && shadingHasWork(planShading(set, index, shadingExists))) {
    status = set.terrain === shadingExists ? 'update_available' : 'changed';
  } else {
    status = 'up_to_date';
  }
  return { status, updates, missing };
}

export function planSet(set: OpenDataSet, index: OpenDataIndex, chartExists: boolean): SetPlan {
  const units = unitsById(index);
  const selected = new Set(set.unitIds);
  const missing = missingUnits(set, units, chartExists);
  const wanted = wantedOverviews(set, index);
  if (!chartExists) {
    return {
      fresh: true,
      add: set.unitIds.map((id) => units.get(id)).filter((u) => u !== undefined),
      remove: [],
      overviews: wanted,
      missing
    };
  }
  const add: OpenDataUnit[] = [];
  const remove: string[] = [];
  for (const id of set.unitIds) {
    const unit = units.get(id);
    // A unit the index stopped listing keeps the rows the chart has.
    if (!unit || set.built[id] === unit.version) {
      continue;
    }
    if (id in set.built) {
      remove.push(id);
    }
    add.push(unit);
  }
  for (const id of Object.keys(set.built)) {
    if (!selected.has(id)) {
      remove.push(id);
    }
  }
  return {
    fresh: false,
    add,
    remove,
    overviews: overviewsDiffer(set, wanted) ? wanted : null,
    missing
  };
}

/** The set as the chart will hold it once `plan` is applied. */
export function afterPlan(
  set: OpenDataSet,
  plan: SetPlan
): Pick<OpenDataSet, 'built' | 'overviews'> {
  const built: Record<string, string> = plan.fresh ? {} : { ...set.built };
  for (const id of plan.remove) {
    delete built[id];
  }
  for (const unit of plan.add) {
    built[unit.id] = unit.version;
  }
  const overviews =
    plan.overviews === null
      ? { ...set.overviews }
      : Object.fromEntries(plan.overviews.map((o) => [o.region, o.version]));
  return { built, overviews };
}

export class OpenDataSetStore {
  private readonly dir: string;
  private readonly ackFile: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, SETS_DIR);
    this.ackFile = path.join(dataDir, ACKNOWLEDGED_FILE);
  }

  private file(id: string): string | null {
    if (!isValidCatalogId(id)) {
      return null;
    }
    const file = path.join(this.dir, `${id}.json`);
    return isWithinBase(file, this.dir) ? file : null;
  }

  list(): OpenDataSet[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    return names
      .filter((n) => n.endsWith('.json'))
      .map((n) => this.get(n.slice(0, -'.json'.length)))
      .filter((s) => s !== null)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id: string): OpenDataSet | null {
    const file = this.file(id);
    if (!file) {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? normalizeSet(parsed as Record<string, unknown>, id)
      : null;
  }

  create(name: string, kind: OpenDataSetKind = 'mbtiles'): OpenDataSet {
    const base = slugifyCatalogName(name);
    let id = base;
    for (let n = 2; fs.existsSync(path.join(this.dir, `${id}.json`)); n++) {
      id = `${base.slice(0, 70)}_${String(n)}`;
    }
    const now = new Date().toISOString();
    const set: OpenDataSet = {
      schemaVersion: OPEN_DATA_SET_SCHEMA_VERSION,
      id,
      name: name.trim(),
      kind,
      folder: DEFAULT_OPEN_DATA_FOLDER,
      unitIds: [],
      built: {},
      overviews: {},
      chartFile: null,
      terrain: true,
      shaded: {},
      shadingFile: null,
      depths: true,
      cells: {},
      cellLists: {},
      surfaces: {},
      surfaceLists: {},
      protectedAreas: true,
      areas: {},
      areaLists: {},
      surfaceFolder: null,
      createdAt: now,
      updatedAt: now,
      lastBuiltAt: null
    };
    this.save(set);
    return set;
  }

  save(set: OpenDataSet): void {
    const file = this.file(set.id);
    if (!file) {
      throw new Error(`Invalid set id: ${set.id}`);
    }
    let previous: Record<string, unknown> = {};
    try {
      previous = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      // A new set.
    }
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...previous, ...set }, null, 2));
    fs.renameSync(tmp, file);
  }

  delete(id: string): boolean {
    const file = this.file(id);
    if (!file || !fs.existsSync(file)) {
      return false;
    }
    fs.rmSync(file);
    return true;
  }

  acknowledged(): boolean {
    return fs.existsSync(this.ackFile);
  }

  acknowledge(): void {
    fs.writeFileSync(this.ackFile, JSON.stringify({ acknowledgedAt: new Date().toISOString() }));
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((v): v is string => typeof v === 'string'))]
    : [];
}

function stringRecord(value: unknown): Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string')
  );
}

const DATASET_FILE =
  /^(?:101ODCXZ\d{1,2}-\d{1,7}-\d{1,7}\.000|102ODCXZ\d{1,2}-\d{1,7}-\d{1,7}\.h5|122ODCXZ\d{1,2}-\d{1,7}-\d{1,7}\.gml)$/;
const isBox = (v: unknown): v is [number, number, number, number] =>
  Array.isArray(v) && v.length === 4 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

function exchangeCell(value: unknown): ExchangeCell | null {
  if (value === null || typeof value !== 'object') {
    return null;
  }
  const c = value as Record<string, unknown>;
  const scale = (v: unknown): v is number => typeof v === 'number' && v > 0;
  return typeof c.dataset === 'string' &&
    DATASET_FILE.test(c.dataset) &&
    typeof c.sha256 === 'string' &&
    isBox(c.bbox) &&
    scale(c.minimumDisplayScale) &&
    scale(c.optimumDisplayScale) &&
    scale(c.maximumDisplayScale)
    ? {
        dataset: c.dataset,
        bbox: c.bbox,
        minimumDisplayScale: c.minimumDisplayScale,
        optimumDisplayScale: c.optimumDisplayScale,
        maximumDisplayScale: c.maximumDisplayScale,
        sha256: c.sha256
      }
    : null;
}

/** A unit whose recorded datasets cannot all be read is left out: its entry falls back to one dataset over the unit. */
function cellListsOf(value: unknown): Record<string, ExchangeCell[]> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, ExchangeCell[]> = {};
  for (const [id, list] of Object.entries(value)) {
    const cells = Array.isArray(list) ? list.map(exchangeCell) : [];
    if (cells.length > 0 && cells.every((c) => c !== null)) {
      out[id] = cells;
    }
  }
  return out;
}

function safeFolder(value: unknown): string {
  if (typeof value !== 'string' || value === '' || path.isAbsolute(value)) {
    return DEFAULT_OPEN_DATA_FOLDER;
  }
  const normal = path.normalize(value);
  return normal.startsWith('..') ? DEFAULT_OPEN_DATA_FOLDER : normal;
}

function normalizeSet(raw: Record<string, unknown>, id: string): OpenDataSet {
  const text = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : fallback);
  const now = new Date().toISOString();
  return {
    schemaVersion:
      typeof raw.schemaVersion === 'number' ? raw.schemaVersion : OPEN_DATA_SET_SCHEMA_VERSION,
    id,
    name: text(raw.name, id),
    kind: raw.kind === 's100' ? 's100' : 'mbtiles',
    folder: safeFolder(raw.folder),
    unitIds: stringList(raw.unitIds),
    built: stringRecord(raw.built),
    overviews: stringRecord(raw.overviews),
    chartFile: typeof raw.chartFile === 'string' ? raw.chartFile : null,
    terrain: typeof raw.terrain === 'boolean' ? raw.terrain : true,
    shaded: stringRecord(raw.shaded),
    shadingFile: typeof raw.shadingFile === 'string' ? raw.shadingFile : null,
    depths: typeof raw.depths === 'boolean' ? raw.depths : true,
    cells: stringRecord(raw.cells),
    cellLists: cellListsOf(raw.cellLists),
    surfaces: stringRecord(raw.surfaces),
    surfaceLists: cellListsOf(raw.surfaceLists),
    protectedAreas: typeof raw.protectedAreas === 'boolean' ? raw.protectedAreas : true,
    areas: stringRecord(raw.areas),
    areaLists: cellListsOf(raw.areaLists),
    surfaceFolder: typeof raw.surfaceFolder === 'string' ? raw.surfaceFolder : null,
    createdAt: text(raw.createdAt, now),
    updatedAt: text(raw.updatedAt, now),
    lastBuiltAt: typeof raw.lastBuiltAt === 'string' ? raw.lastBuiltAt : null
  };
}
