/**
 * The Open Data Charts index as this plugin reads it. The format is
 * published by the open-data-charts repository (`docs/index-format.md`
 * there): additive changes keep `schemaVersion`, unknown fields are
 * ignored, and an entry this version cannot read is skipped, never the
 * whole file. Only a newer `schemaVersion` makes the file unusable, and
 * then the charts already built stay as they are.
 */

import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { parseUnitId, UNIT_ZOOM, unitId } from './tiles.js';

export const OPEN_DATA_INDEX_SCHEMA_VERSION = 1;

/** The quality categories this version knows, best first; others show as "Other". */
export const QUALITY_CATEGORIES = [
  { id: 'multibeam', label: 'Multibeam survey' },
  { id: 'survey-recent', label: 'Survey since 1990' },
  { id: 'survey-old', label: 'Survey before 1990' },
  { id: 'model', label: 'Model only' },
  { id: 'satellite', label: 'Satellite-derived' },
  { id: 'model-coarse', label: 'Deep water, coarse model' },
  { id: 'none', label: 'No depth data' }
] as const;

// Ids and versions become parts of cache file names.
const SafeToken = Type.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' });
const HttpUrl = Type.String({ pattern: '^https?://' });
const Sha256 = Type.String({ pattern: '^[0-9a-fA-F]{64}$' });
const Zoom = Type.Integer({ minimum: 0, maximum: 24 });
const Bbox = Type.Tuple([
  Type.Number({ minimum: -180, maximum: 180 }),
  Type.Number({ minimum: -90, maximum: 90 }),
  Type.Number({ minimum: -180, maximum: 180 }),
  Type.Number({ minimum: -90, maximum: 90 })
]);

const OverviewSchema = Type.Object({
  url: HttpUrl,
  sha256: Sha256,
  size: Type.Integer({ minimum: 1 }),
  version: SafeToken,
  minzoom: Zoom,
  maxzoom: Zoom
});

const RegionSchema = Type.Object({
  id: SafeToken,
  name: Type.String({ minLength: 1 }),
  bbox: Bbox,
  overview: Type.Optional(Type.Union([Type.Null(), OverviewSchema])),
  sources: Type.Optional(Type.Array(Type.String()))
});

// A unit's terrain shading: a raster MBTiles over the same z9 tile.
const HillshadeSchema = Type.Object({
  url: HttpUrl,
  sha256: Sha256,
  size: Type.Integer({ minimum: 1 }),
  minzoom: Zoom,
  maxzoom: Zoom
});

const DisplayScale = Type.Integer({ minimum: 1 });

// One S-101 cell of a unit: the overview over the z9 tile or a detail cell over a z12 tile.
const S101CellSchema = Type.Object({
  dataset: Type.String({ pattern: '^101ODCXZ[0-9]{1,2}-[0-9]{1,7}-[0-9]{1,7}\\.000$' }),
  bbox: Bbox,
  minimumDisplayScale: DisplayScale,
  optimumDisplayScale: DisplayScale,
  maximumDisplayScale: DisplayScale,
  size: Type.Integer({ minimum: 1 }),
  sha256: Sha256
});

// The unit as S-101 ENC cells (ISO 8211), all in one zip.
const S101Schema = Type.Object({
  url: HttpUrl,
  sha256: Sha256,
  size: Type.Integer({ minimum: 1 }),
  cells: Type.Array(S101CellSchema, { minItems: 1 })
});

// A unit's depths as an S-102 bathymetric surface (HDF5) over the same z9 tile.
const S102Schema = Type.Object({
  url: HttpUrl,
  sha256: Sha256,
  size: Type.Integer({ minimum: 1 }),
  verticalDatum: Type.Optional(Type.Integer())
});

const UnitSchema = Type.Object({
  id: Type.String(),
  region: SafeToken,
  z: Type.Literal(UNIT_ZOOM),
  x: Type.Integer({ minimum: 0 }),
  y: Type.Integer({ minimum: 0 }),
  bbox: Bbox,
  version: SafeToken,
  url: HttpUrl,
  size: Type.Integer({ minimum: 1 }),
  sha256: Sha256,
  minzoom: Zoom,
  maxzoom: Zoom,
  built: Type.Optional(Type.String()),
  quality: Type.Optional(
    Type.Object({
      best: Type.String(),
      share: Type.Optional(Type.Record(Type.String(), Type.Number()))
    })
  ),
  surveys: Type.Optional(Type.Number()),
  changes: Type.Optional(Type.String()),
  hillshade: Type.Optional(HillshadeSchema),
  s101Cells: Type.Optional(S101Schema),
  s102: Type.Optional(S102Schema)
});

export type OpenDataOverview = Static<typeof OverviewSchema>;
export type OpenDataRegion = Static<typeof RegionSchema>;
export type OpenDataUnit = Static<typeof UnitSchema>;
export type OpenDataHillshade = Static<typeof HillshadeSchema>;
export type OpenDataS101 = Static<typeof S101Schema>;
export type OpenDataS101Cell = Static<typeof S101CellSchema>;
export type OpenDataS102 = Static<typeof S102Schema>;

export interface OpenDataIndex {
  generated: string | null;
  disclaimer: string | null;
  attribution: string | null;
  regions: OpenDataRegion[];
  units: OpenDataUnit[];
}

export type InterpretedOpenDataIndex =
  | { ok: true; index: OpenDataIndex; skipped: number }
  | { ok: false; reason: 'invalid' | 'incompatible'; message: string };

const DAMAGED = 'The Open Data Charts index is damaged. Try Refresh again later.';

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The unit without a shading, S-101 cells or S-102 surface this version cannot read: the unit's chart still is. */
function withoutUnreadableExtras(item: unknown): unknown {
  if (item === null || typeof item !== 'object') {
    return item;
  }
  const { hillshade, s101Cells, s102, ...unit } = item as Record<string, unknown>;
  return {
    ...unit,
    ...(Value.Check(HillshadeSchema, hillshade) &&
    hillshade.minzoom >= UNIT_ZOOM &&
    hillshade.minzoom <= hillshade.maxzoom
      ? { hillshade }
      : {}),
    ...(Value.Check(S101Schema, s101Cells) ? { s101Cells } : {}),
    ...(Value.Check(S102Schema, s102) ? { s102 } : {})
  };
}

const CELL_TILE = /^101ODCXZ(\d+)-(\d+)-(\d+)\.000$/;
// Tile x and y at this zoom still fit the 32 bits JavaScript shifts in.
const MAX_CELL_ZOOM = 24;

/** Cells named once each, every one over a tile inside the unit, so units never share a file. */
function cellsInUnit(s101: OpenDataS101, unit: OpenDataUnit): boolean {
  const names = new Set(s101.cells.map((c) => c.dataset));
  return (
    names.size === s101.cells.length &&
    s101.cells.every((c) => {
      const [, z, x, y] = (CELL_TILE.exec(c.dataset) ?? []).map(Number);
      const shift = z - UNIT_ZOOM;
      return z <= MAX_CELL_ZOOM && shift >= 0 && x >> shift === unit.x && y >> shift === unit.y;
    })
  );
}

/**
 * A unit whose id, tile and zoom range agree, so its rows can be told apart.
 * Its id is the tile's one spelling: two ids for one tile would claim the same cells.
 */
function isUsableUnit(unit: OpenDataUnit): boolean {
  const tile = parseUnitId(unit.id);
  return (
    tile !== null &&
    unitId(tile) === unit.id &&
    tile.x === unit.x &&
    tile.y === unit.y &&
    unit.minzoom >= UNIT_ZOOM &&
    unit.minzoom <= unit.maxzoom
  );
}

export function interpretOpenDataIndex(raw: unknown): InterpretedOpenDataIndex {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'invalid', message: DAMAGED };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.schemaVersion !== 'number' || !Number.isInteger(obj.schemaVersion)) {
    return { ok: false, reason: 'invalid', message: DAMAGED };
  }
  if (obj.schemaVersion > OPEN_DATA_INDEX_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: 'incompatible',
      message:
        'The Open Data Charts index uses a newer format than this version of the plugin. Update the plugin to use it; the charts already built stay as they are.'
    };
  }
  if (
    obj.schemaVersion < OPEN_DATA_INDEX_SCHEMA_VERSION ||
    !Array.isArray(obj.regions) ||
    !Array.isArray(obj.units)
  ) {
    return { ok: false, reason: 'invalid', message: DAMAGED };
  }

  let skipped = 0;
  const regions: OpenDataRegion[] = [];
  const regionIds = new Set<string>();
  for (const item of obj.regions as unknown[]) {
    if (Value.Check(RegionSchema, item) && !regionIds.has(item.id)) {
      regionIds.add(item.id);
      regions.push(item);
    } else {
      skipped++;
    }
  }
  const units: OpenDataUnit[] = [];
  const unitIds = new Set<string>();
  for (const raw of obj.units as unknown[]) {
    const item = withoutUnreadableExtras(raw);
    if (Value.Check(UnitSchema, item) && isUsableUnit(item) && !unitIds.has(item.id)) {
      unitIds.add(item.id);
      const { s101Cells, ...rest } = item;
      units.push(s101Cells && cellsInUnit(s101Cells, item) ? item : rest);
    } else {
      skipped++;
    }
  }
  return {
    ok: true,
    index: {
      generated: optionalString(obj.generated),
      disclaimer: optionalString(obj.disclaimer),
      attribution: optionalString(obj.attribution),
      regions,
      units
    },
    skipped
  };
}
