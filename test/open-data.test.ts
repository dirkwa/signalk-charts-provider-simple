/**
 * Open Data Charts: unit geometry, reading the index, planning a set's
 * build, assembling units into one MBTiles and updating one unit's rows,
 * the download cache, and a whole build from a local HTTP server.
 */

import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';

import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { fromGeojsonVt } from 'vt-pbf';

import {
  parseUnitId,
  unitBounds,
  unitOfTile,
  UNIT_ROWS_SQL
} from '../dist/utils/open-data/tiles.js';
import { OpenDataIndexManager } from '../dist/utils/open-data/index-manager.js';
import { interpretOpenDataIndex } from '../dist/utils/open-data/index-schema.js';
import { surfaceChartsToAnnounce } from '../dist/utils/open-data/surface-deltas.js';
import { writeSurfaces } from '../dist/utils/open-data/surfaces.js';
import type { OpenDataIndex, OpenDataUnit } from '../dist/utils/open-data/index-schema.js';
import {
  afterPlan,
  afterShading,
  afterSurfaces,
  OpenDataSetStore,
  planSet,
  planShading,
  planSurfaces,
  setState,
  type OpenDataSet
} from '../dist/utils/open-data/sets.js';
import {
  assembleChart,
  mergeVectorLayers,
  NotPatchableError
} from '../dist/utils/open-data/assemble.js';
import { UnitCache } from '../dist/utils/open-data/unit-cache.js';
import { OpenDataCharts } from '../dist/utils/open-data/service.js';
import { MBTilesReader } from '../dist/utils/mbtiles-reader.js';
import { readExchangeSets } from '../dist/utils/s100-exchange-set.js';
import { storedZip } from './land-fixtures.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'open-data-test-'));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function tmpDir(name: string): string {
  return fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
}

interface TileRow {
  z: number;
  x: number;
  row: number;
  data: string | Uint8Array;
}

/** Every stored tile of unit (x, y) from z9 to `maxzoom`, plus one of a neighbour. */
function unitTiles(x: number, y: number, version: string, maxzoom = 11): TileRow[] {
  const rows: TileRow[] = [];
  for (let z = 9; z <= maxzoom; z++) {
    const scale = 2 ** (z - 9);
    for (let dx = 0; dx < scale; dx++) {
      for (let dy = 0; dy < scale; dy++) {
        const xyzY = y * scale + dy;
        rows.push({
          z,
          x: x * scale + dx,
          row: 2 ** z - 1 - xyzY,
          data: `${String(x)}-${String(y)}@${version}`
        });
      }
    }
  }
  // A tiler's buffer tile of the unit to the east.
  rows.push({ z: 9, x: x + 1, row: 511 - y, data: `buffer@${version}` });
  return rows;
}

/**
 * A unit file as tippecanoe writes it (deduplicated `map`/`images` and a
 * `tiles` view) or as a plain `tiles` table.
 */
function writeMbtiles(
  file: string,
  rows: TileRow[],
  layers: string[],
  style: 'view' | 'table' = 'view'
): void {
  fs.rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE metadata (name TEXT, value TEXT)');
  if (style === 'table') {
    db.exec(
      'CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB)'
    );
    const insert = db.prepare('INSERT INTO tiles VALUES (?, ?, ?, ?)');
    for (const r of rows) {
      insert.run(r.z, r.x, r.row, Buffer.from(r.data));
    }
  } else {
    db.exec(`
      CREATE TABLE map (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_id TEXT);
      CREATE TABLE images (zoom_level INTEGER, tile_data BLOB, tile_id TEXT);
      CREATE VIEW tiles AS SELECT map.zoom_level AS zoom_level, map.tile_column AS tile_column,
        map.tile_row AS tile_row, images.tile_data AS tile_data
        FROM map JOIN images ON images.tile_id = map.tile_id AND images.zoom_level = map.zoom_level;
    `);
    const map = db.prepare('INSERT INTO map VALUES (?, ?, ?, ?)');
    const images = db.prepare('INSERT INTO images VALUES (?, ?, ?)');
    rows.forEach((r, i) => {
      map.run(r.z, r.x, r.row, String(i));
      images.run(r.z, Buffer.from(r.data), String(i));
    });
  }
  const json = JSON.stringify({
    vector_layers: layers.map((id) => ({
      id,
      minzoom: 9,
      maxzoom: 11,
      fields: { [`${id}_F`]: 'String' }
    }))
  });
  db.prepare("INSERT INTO metadata VALUES ('json', ?)").run(json);
  db.prepare("INSERT INTO metadata VALUES ('format', 'pbf')").run();
  db.close();
}

function readTiles(file: string): Map<string, string> {
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = db
    .prepare('SELECT zoom_level AS z, tile_column AS x, tile_row AS r, tile_data AS d FROM tiles')
    .all() as { z: number; x: number; r: number; d: Uint8Array }[];
  db.close();
  return new Map(
    rows.map((r) => [`${String(r.z)}/${String(r.x)}/${String(r.r)}`, Buffer.from(r.d).toString()])
  );
}

function readMetadata(file: string): Record<string, string> {
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = db.prepare('SELECT name, value FROM metadata').all() as {
    name: string;
    value: string;
  }[];
  db.close();
  return Object.fromEntries(rows.map((r) => [r.name, r.value]));
}

function unit(id: string, version: string, extra: Partial<OpenDataUnit> = {}): OpenDataUnit {
  const tile = parseUnitId(id);
  assert.ok(tile);
  const [w, s, e, n] = unitBounds(tile);
  return {
    id,
    region: 'new-caledonia',
    z: 9,
    x: tile.x,
    y: tile.y,
    bbox: [w, s, e, n],
    version,
    url: `https://example.com/${id}.${version}.mbtiles`,
    size: 100,
    sha256: 'a'.repeat(64),
    minzoom: 9,
    maxzoom: 15,
    quality: { best: 'multibeam', share: { multibeam: 1 } },
    ...extra
  };
}

function emptySet(unitIds: string[], built: Record<string, string> = {}): OpenDataSet {
  return {
    schemaVersion: 1,
    id: 'noumea',
    name: 'Nouméa',
    kind: 'mbtiles',
    folder: 'Open Data Charts',
    unitIds,
    built,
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
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
    lastBuiltAt: null
  };
}

/** The unit as the slim index lists it: its S-100 zips without the lists of their datasets. */
function slimUnit({ s101Cells, s102Tiles, s122, ...unit }: OpenDataUnit): OpenDataUnit {
  return {
    ...unit,
    ...(s101Cells ? { s101Cells: { ...s101Cells, cells: undefined } } : {}),
    ...(s102Tiles ? { s102Tiles: { ...s102Tiles, surfaces: undefined } } : {}),
    ...(s122 ? { s122: { ...s122, datasets: undefined } } : {})
  };
}

function indexOf(units: OpenDataUnit[]): OpenDataIndex {
  return {
    generated: null,
    disclaimer: 'Not for navigation.',
    attribution: 'Shom; (c) OpenStreetMap contributors',
    regions: [{ id: 'new-caledonia', name: 'New Caledonia', bbox: [158, -26, 172, -17] }],
    units
  };
}

describe('unit geometry', () => {
  it('finds the z9 ancestor of a TMS row', () => {
    // Unit z9-492-288 (Nouméa) is TMS row 511 - 288 = 223 at z9.
    assert.deepStrictEqual(unitOfTile(9, 492, 223), { x: 492, y: 288 });
    // Its z15 tiles: XYZ rows 288*64 .. 288*64+63.
    const z = 15;
    const topXyz = 288 * 64;
    assert.deepStrictEqual(unitOfTile(z, 492 * 64, 2 ** z - 1 - topXyz), { x: 492, y: 288 });
    assert.deepStrictEqual(unitOfTile(z, 492 * 64 + 63, 2 ** z - 1 - (topXyz + 63)), {
      x: 492,
      y: 288
    });
    assert.deepStrictEqual(unitOfTile(z, 492 * 64, 2 ** z - 1 - (topXyz + 64)), {
      x: 492,
      y: 289
    });
    assert.strictEqual(unitOfTile(8, 246, 111), null);
  });

  it('selects the same rows in SQL', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER)');
    const insert = db.prepare('INSERT INTO tiles VALUES (?, ?, ?)');
    const rows = [...unitTiles(492, 288, 'a', 12), ...unitTiles(493, 288, 'a', 12)];
    for (const r of rows) {
      insert.run(r.z, r.x, r.row);
    }
    insert.run(8, 246, 111);
    const picked = db
      .prepare(
        `SELECT zoom_level AS z, tile_column AS x, tile_row AS row FROM tiles WHERE ${UNIT_ROWS_SQL}`
      )
      .all({ ux: 492, uy: 288 }) as { z: number; x: number; row: number }[];
    const expected = rows.filter((r) => {
      const u = unitOfTile(r.z, r.x, r.row);
      return u?.x === 492 && u.y === 288;
    });
    assert.strictEqual(picked.length, expected.length);
    assert.ok(picked.every((r) => unitOfTile(r.z, r.x, r.row)?.x === 492));
    db.close();
  });

  it('parses unit ids and computes the Nouméa unit bounds', () => {
    assert.deepStrictEqual(parseUnitId('z9-492-288'), { x: 492, y: 288 });
    assert.strictEqual(parseUnitId('z9-512-0'), null);
    assert.strictEqual(parseUnitId('z9-../-1'), null);
    const [w, s, e, n] = unitBounds({ x: 492, y: 288 });
    assert.strictEqual(w, 165.9375);
    assert.strictEqual(e, 166.640625);
    assert.ok(Math.abs(s - -22.593726) < 1e-5);
    assert.ok(Math.abs(n - -21.943046) < 1e-5);
  });
});

describe('interpretOpenDataIndex', () => {
  const good = {
    schemaVersion: 1,
    generated: '2026-12-01T03:00:00Z',
    disclaimer: 'Not for navigation.',
    attribution: 'Shom',
    aFieldFromTheFuture: { x: 1 },
    regions: [
      { id: 'new-caledonia', name: 'New Caledonia', bbox: [158, -26, 172, -17], overview: null },
      { id: 'bad region', name: 'x', bbox: [0, 0, 1, 1] }
    ],
    units: [
      { ...unit('z9-492-288', 'v1'), somethingNew: true },
      { ...unit('z9-493-288', 'v1'), quality: { best: 'satellite-derived' } },
      { ...unit('z9-494-288', 'v1'), x: 1 },
      { ...unit('z9-495-288', 'v1'), sha256: 'nope' },
      { ...unit('z9-496-288', 'v1'), z: 10 },
      { ...unit('z9-497-288', '../evil') },
      unit('z9-492-288', 'v2'),
      'garbage'
    ]
  };

  it('keeps readable entries, ignores unknown fields and skips the rest', () => {
    const result = interpretOpenDataIndex(good);
    assert.ok(result.ok);
    assert.deepStrictEqual(
      result.index.units.map((u) => `${u.id}@${u.version}`),
      ['z9-492-288@v1', 'z9-493-288@v1']
    );
    assert.strictEqual(result.index.units[1].quality?.best, 'satellite-derived');
    assert.deepStrictEqual(
      result.index.regions.map((r) => r.id),
      ['new-caledonia']
    );
    assert.strictEqual(result.skipped, 7);
    assert.strictEqual(result.index.attribution, 'Shom');
  });

  it('drops a terrain shading it cannot read and keeps the unit', () => {
    const hillshade = {
      url: 'https://example.com/s.mbtiles',
      sha256: 'c'.repeat(64),
      size: 10,
      minzoom: 9,
      maxzoom: 12
    };
    const result = interpretOpenDataIndex({
      ...good,
      units: [
        { ...unit('z9-492-288', 'v1'), hillshade },
        { ...unit('z9-493-288', 'v1'), hillshade: { ...hillshade, sha256: 'nope' } },
        { ...unit('z9-494-288', 'v1'), hillshade: { ...hillshade, minzoom: 8 } }
      ]
    });
    assert.ok(result.ok);
    assert.deepStrictEqual(
      result.index.units.map((u) => [u.id, u.hillshade?.size ?? null]),
      [
        ['z9-492-288', 10],
        ['z9-493-288', null],
        ['z9-494-288', null]
      ]
    );
    assert.strictEqual(result.skipped, 1, 'only the bad region');
  });

  it('reports a newer schemaVersion as incompatible', () => {
    const result = interpretOpenDataIndex({ ...good, schemaVersion: 2 });
    assert.ok(!result.ok);
    assert.strictEqual(result.reason, 'incompatible');
  });

  it('rejects a file that is not an index', () => {
    for (const raw of [null, [], {}, { schemaVersion: 1 }, { schemaVersion: '1' }]) {
      const result = interpretOpenDataIndex(raw);
      assert.ok(!result.ok);
      assert.strictEqual(result.reason, 'invalid');
    }
  });
});

describe('planning a set', () => {
  const a1 = unit('z9-492-288', 'v1');
  const b1 = unit('z9-493-288', 'v1');
  const b2 = unit('z9-493-288', 'v2', { changes: 'Seamarks updated' });

  it('builds every selected unit when there is no chart', () => {
    const plan = planSet(emptySet([a1.id, b1.id, 'z9-1-1']), indexOf([a1, b1]), false);
    assert.strictEqual(plan.fresh, true);
    assert.deepStrictEqual(
      plan.add.map((u) => u.id),
      [a1.id, b1.id]
    );
    assert.deepStrictEqual(plan.missing, ['z9-1-1']);
  });

  it('updates only the unit whose version changed', () => {
    const set = emptySet([a1.id, b1.id], { [a1.id]: 'v1', [b1.id]: 'v1' });
    const index = indexOf([a1, b2]);
    const state = setState(set, index, true);
    assert.strictEqual(state.status, 'update_available');
    assert.deepStrictEqual(state.updates, [
      { id: b1.id, from: 'v1', to: 'v2', changes: 'Seamarks updated' }
    ]);
    const plan = planSet(set, index, true);
    assert.strictEqual(plan.fresh, false);
    assert.deepStrictEqual(
      plan.add.map((u) => `${u.id}@${u.version}`),
      [`${b1.id}@v2`]
    );
    assert.deepStrictEqual(plan.remove, [b1.id]);
    assert.strictEqual(plan.overviews, null);
    assert.deepStrictEqual(afterPlan(set, plan).built, { [a1.id]: 'v1', [b1.id]: 'v2' });
  });

  it('removes a unit taken out of the set and keeps one the index dropped', () => {
    const set = emptySet([a1.id, 'z9-1-1'], { [a1.id]: 'v1', [b1.id]: 'v1', 'z9-1-1': 'v0' });
    const index = indexOf([a1, b1]);
    assert.strictEqual(setState(set, index, true).status, 'changed');
    const plan = planSet(set, index, true);
    assert.deepStrictEqual(plan.add, []);
    assert.deepStrictEqual(plan.remove, [b1.id]);
    assert.deepStrictEqual(afterPlan(set, plan).built, { [a1.id]: 'v1', 'z9-1-1': 'v0' });
  });

  it('is up to date when every version matches, and plans the region overview', () => {
    const set = emptySet([a1.id], { [a1.id]: 'v1' });
    assert.strictEqual(setState(set, indexOf([a1]), true).status, 'up_to_date');
    assert.strictEqual(setState(set, indexOf([a1]), false).status, 'not_built');
    const withOverview = indexOf([a1]);
    withOverview.regions[0].overview = {
      url: 'https://example.com/o.mbtiles',
      sha256: 'b'.repeat(64),
      size: 10,
      version: 'o1',
      minzoom: 0,
      maxzoom: 8
    };
    const plan = planSet(set, withOverview, true);
    assert.deepStrictEqual(
      plan.overviews?.map((o) => `${o.region}@${o.version}`),
      ['new-caledonia@o1']
    );
    assert.deepStrictEqual(afterPlan(set, plan).overviews, { 'new-caledonia': 'o1' });
  });

  it('reports a new overview version as an update', () => {
    const set = { ...emptySet([a1.id], { [a1.id]: 'v1' }), overviews: { 'new-caledonia': 'o1' } };
    const index = indexOf([a1]);
    const overview = {
      url: 'https://example.com/o.mbtiles',
      sha256: 'b'.repeat(64),
      size: 10,
      version: 'o1',
      minzoom: 0,
      maxzoom: 8
    };
    index.regions[0].overview = overview;
    assert.strictEqual(setState(set, index, true).status, 'up_to_date');
    index.regions[0].overview = { ...overview, version: 'o2' };
    assert.strictEqual(setState(set, index, true).status, 'update_available');
  });

  it('counts a unit the index dropped as missing once the chart is gone', () => {
    const set = emptySet([a1.id, 'z9-1-1'], { [a1.id]: 'v1', 'z9-1-1': 'v0' });
    const index = indexOf([a1]);
    assert.deepStrictEqual(setState(set, index, true).missing, []);
    assert.deepStrictEqual(setState(set, index, false).missing, ['z9-1-1']);
    assert.deepStrictEqual(planSet(set, index, false).missing, ['z9-1-1']);
  });
});

describe('planning a set’s terrain shading', () => {
  const shade = (version: string) => ({
    url: `https://example.com/s.${version}.mbtiles`,
    sha256: 'c'.repeat(64),
    size: 7,
    minzoom: 9,
    maxzoom: 12
  });
  const a1 = unit('z9-492-288', 'v1', { hillshade: shade('v1') });
  const b1 = unit('z9-493-288', 'v1', { hillshade: shade('v1') });
  const b2 = unit('z9-493-288', 'v2', { hillshade: shade('v2') });
  const sea = unit('z9-494-288', 'v1');

  it('shades every selected unit that has a shading when there is none yet', () => {
    const set = emptySet([a1.id, b1.id, sea.id]);
    const plan = planShading(set, indexOf([a1, b1, sea]), false);
    assert.strictEqual(plan.fresh, true);
    assert.deepStrictEqual(
      plan.add.map((s) => `${s.id}@${s.version}`),
      [`${a1.id}@v1`, `${b1.id}@v1`]
    );
    assert.deepStrictEqual(afterShading(set, plan), { [a1.id]: 'v1', [b1.id]: 'v1' });
  });

  it('replaces only a changed unit’s shading and reports it as an update', () => {
    const built = { [a1.id]: 'v1', [b1.id]: 'v1' };
    const set = { ...emptySet([a1.id, b1.id], built), shaded: built };
    assert.strictEqual(setState(set, indexOf([a1, b1]), true, true).status, 'up_to_date');
    const plan = planShading(set, indexOf([a1, b2]), true);
    assert.deepStrictEqual(
      plan.add.map((s) => `${s.id}@${s.version}`),
      [`${b1.id}@v2`]
    );
    assert.deepStrictEqual(plan.remove, [b1.id]);
  });

  it('takes the shading out when terrain is switched off, and keeps a dropped unit’s', () => {
    const shaded = { [a1.id]: 'v1', 'z9-1-1': 'v0' };
    const set = { ...emptySet([a1.id, 'z9-1-1'], shaded), shaded };
    const index = indexOf([a1]);
    assert.deepStrictEqual(planShading(set, index, true), { fresh: false, add: [], remove: [] });
    const off = { ...set, terrain: false };
    assert.strictEqual(setState(off, index, true, true).status, 'changed');
    const plan = planShading(off, index, true);
    assert.deepStrictEqual(plan.remove.sort(), ['z9-1-1', a1.id]);
    assert.deepStrictEqual(afterShading(off, plan), {});
  });

  it('wants nothing from an index without shading', () => {
    const set = emptySet([sea.id], { [sea.id]: 'v1' });
    assert.strictEqual(setState(set, indexOf([sea]), true, false).status, 'up_to_date');
  });
});

describe('planning an S-100 set’s exchange set', () => {
  const surface = (version: string, x = 492) => ({
    url: `https://example.com/s.${version}.s102.zip`,
    sha256: 'd'.repeat(64),
    size: 5,
    verticalDatum: 23,
    surfaces: [
      cellEntry(`102ODCXZ9-${String(x)}-288.h5`, [1_500_000, 180_000, 90_000]),
      cellEntry(`102ODCXZ12-${String(x * 8 + 1)}-2307.h5`, [90_000, 22_000, 4_000])
    ]
  });
  const cellEntry = (dataset: string, scales: [number, number, number]) => ({
    dataset,
    bbox: [166, -22.5, 166.7, -22] as [number, number, number, number],
    minimumDisplayScale: scales[0],
    optimumDisplayScale: scales[1],
    maximumDisplayScale: scales[2],
    size: 3,
    sha256: 'e'.repeat(64)
  });
  const cell = (version: string, x: number) => ({
    url: `https://example.com/s.${version}.s101.zip`,
    sha256: 'c'.repeat(64),
    size: 7,
    cells: [
      cellEntry(`101ODCXZ9-${String(x)}-288.000`, [1_500_000, 180_000, 90_000]),
      cellEntry(`101ODCXZ12-${String(x * 8 + 1)}-2307.000`, [90_000, 22_000, 4_000])
    ]
  });
  const both = (version: string, x: number) => ({
    s101Cells: cell(version, x),
    s102Tiles: surface(version, x)
  });
  const a1 = unit('z9-492-288', 'v1', both('v1', 492));
  const b1 = unit('z9-493-288', 'v1', both('v1', 493));
  const b2 = unit('z9-493-288', 'v2', both('v2', 493));
  const land = unit('z9-494-288', 'v1');
  const s100Set = (unitIds: string[], held: Record<string, string> = {}): OpenDataSet => ({
    ...emptySet(unitIds),
    kind: 's100',
    cells: held,
    surfaces: held
  });
  const names = (plan: { add: { product: string; id: string; version: string }[] }) =>
    plan.add.map((s) => `${s.product} ${s.id}@${s.version}`);

  it('adds the cells and surfaces of the selected units that have them', () => {
    const set = s100Set([a1.id, b1.id, land.id]);
    const plan = planSurfaces(set, indexOf([a1, b1, land]), false);
    assert.deepStrictEqual(names(plan), [
      `S-101 ${a1.id}@v1`,
      `S-102 ${a1.id}@v1`,
      `S-101 ${b1.id}@v1`,
      `S-102 ${b1.id}@v1`
    ]);
    const held = { [a1.id]: 'v1', [b1.id]: 'v1' };
    assert.deepStrictEqual(afterSurfaces(set, plan, false), {
      cells: held,
      cellLists: { [a1.id]: a1.s101Cells?.cells, [b1.id]: b1.s101Cells?.cells },
      surfaces: held,
      surfaceLists: { [a1.id]: a1.s102Tiles?.surfaces, [b1.id]: b1.s102Tiles?.surfaces },
      areas: {},
      areaLists: {}
    });
    assert.strictEqual(
      setState(set, indexOf([a1, b1, land]), false, false, false).status,
      'not_built'
    );
  });

  it('replaces only a changed unit’s files and reports it as an update', () => {
    const set = s100Set([a1.id, b1.id], { [a1.id]: 'v1', [b1.id]: 'v1' });
    assert.strictEqual(setState(set, indexOf([a1, b1]), false, false, true).status, 'up_to_date');
    const state = setState(set, indexOf([a1, b2]), false, false, true);
    assert.strictEqual(state.status, 'update_available');
    assert.deepStrictEqual(state.updates, [{ id: b1.id, from: 'v1', to: 'v2' }]);
    const plan = planSurfaces(set, indexOf([a1, b2]), true);
    assert.deepStrictEqual(names(plan), [`S-101 ${b1.id}@v2`, `S-102 ${b1.id}@v2`]);
    assert.deepStrictEqual(plan.remove, []);
  });

  it('reports an update of a unit that has a surface and no cell', () => {
    const surfaceOnly = (version: string) =>
      unit('z9-495-288', version, { s102Tiles: surface(version, 495) });
    const set = { ...s100Set([], {}), unitIds: ['z9-495-288'], surfaces: { 'z9-495-288': 'v1' } };
    const state = setState(set, indexOf([surfaceOnly('v2')]), false, false, true);
    assert.strictEqual(state.status, 'update_available');
    assert.deepStrictEqual(state.updates, [{ id: 'z9-495-288', from: 'v1', to: 'v2' }]);
    assert.deepStrictEqual(state.missing, []);
  });

  it('takes the surfaces out when depths are switched off, and keeps a dropped unit’s', () => {
    const set = s100Set([a1.id, 'z9-1-1'], { [a1.id]: 'v1', 'z9-1-1': 'v0' });
    const index = indexOf([a1]);
    assert.deepStrictEqual(planSurfaces(set, index, true), { add: [], remove: [] });
    const off = { ...set, depths: false };
    assert.strictEqual(setState(off, index, false, false, true).status, 'changed');
    const plan = planSurfaces(off, index, true);
    assert.deepStrictEqual(plan.remove.map((r) => `${r.product} ${r.id}`).sort(), [
      'S-102 z9-1-1',
      `S-102 ${a1.id}`
    ]);
    assert.deepStrictEqual(afterSurfaces(off, plan, true), {
      cells: { [a1.id]: 'v1', 'z9-1-1': 'v0' },
      cellLists: {},
      surfaces: {},
      surfaceLists: {},
      areas: {},
      areaLists: {}
    });
  });

  it('takes an MBTiles set’s surfaces out on its next update, without asking for one', () => {
    const held = { [a1.id]: 'v1' };
    const set = { ...emptySet([a1.id], held), surfaces: held };
    assert.strictEqual(setState(set, indexOf([a1]), true, false, true).status, 'up_to_date');
    const plan = planSurfaces(set, indexOf([a1]), true);
    assert.deepStrictEqual(plan, { add: [], remove: [{ product: 'S-102', id: a1.id }] });
  });

  it('drops a cell the index entry cannot describe and keeps the unit', () => {
    const result = interpretOpenDataIndex({
      schemaVersion: 1,
      ...indexOf([a1, { ...b1, s101Cells: { ...cell('v1', 493), size: 0 } }])
    });
    assert.ok(result.ok);
    assert.deepStrictEqual(
      result.index.units.map((u) => [u.id, u.s101Cells !== undefined, u.s102Tiles !== undefined]),
      [
        [a1.id, true, true],
        [b1.id, false, true]
      ]
    );
  });

  it('skips a unit whose id spells its tile another way', () => {
    const result = interpretOpenDataIndex({
      schemaVersion: 1,
      ...indexOf([a1, { ...unit('z9-49-28', 'v1'), id: 'z9-049-028' }])
    });
    assert.ok(result.ok);
    assert.deepStrictEqual(
      result.index.units.map((u) => u.id),
      [a1.id]
    );
  });

  it('drops cells that lie outside their unit or are named twice', () => {
    const [overview, detail] = cell('v1', 493).cells;
    const result = interpretOpenDataIndex({
      schemaVersion: 1,
      ...indexOf([
        { ...a1, s101Cells: cell('v1', 493) },
        { ...b1, s101Cells: { ...cell('v1', 493), cells: [overview, detail, detail] } },
        unit('z9-494-288', 'v1', { s101Cells: cell('v1', 494) }),
        // At z41 the shifts wrap around and would place this cell in its unit.
        unit('z9-495-288', 'v1', {
          s101Cells: {
            ...cell('v1', 495),
            cells: [{ ...cell('v1', 495).cells[0], dataset: '101ODCXZ41-495-288.000' }]
          }
        })
      ])
    });
    assert.ok(result.ok);
    assert.deepStrictEqual(
      result.index.units.map((u) => [u.id, u.s101Cells !== undefined]),
      [
        [a1.id, false],
        [b1.id, false],
        ['z9-494-288', true],
        ['z9-495-288', false]
      ]
    );
  });

  it('drops a surface the index entry cannot describe and keeps the unit', () => {
    const result = interpretOpenDataIndex({
      schemaVersion: 1,
      ...indexOf([a1, { ...b1, s102Tiles: { ...surface('v1', 493), sha256: 'nope' } }])
    });
    assert.ok(result.ok);
    assert.deepStrictEqual(
      result.index.units.map((u) => [u.id, u.s102Tiles !== undefined]),
      [
        [a1.id, true],
        [b1.id, false]
      ]
    );
  });

  it('drops surfaces that lie outside their unit', () => {
    const result = interpretOpenDataIndex({
      schemaVersion: 1,
      ...indexOf([a1, { ...b1, s102Tiles: surface('v1', 492) }])
    });
    assert.ok(result.ok);
    assert.deepStrictEqual(
      result.index.units.map((u) => [u.id, u.s101Cells !== undefined, u.s102Tiles !== undefined]),
      [
        [a1.id, true, true],
        [b1.id, true, false]
      ]
    );
  });

  const areas = (x: number) => ({
    url: `https://example.com/s.v1.s122.zip`,
    sha256: 'f'.repeat(64),
    size: 4,
    datasets: [cellEntry(`122ODCXZ9-${String(x)}-288.gml`, [1_500_000, 180_000, 4_000])]
  });

  it('adds a unit’s protected areas while they are on and takes them out when off', () => {
    const withAreas = { ...a1, s122: areas(492) };
    const set = s100Set([a1.id]);
    const plan = planSurfaces(set, indexOf([withAreas]), false);
    assert.deepStrictEqual(names(plan), [
      `S-101 ${a1.id}@v1`,
      `S-102 ${a1.id}@v1`,
      `S-122 ${a1.id}@v1`
    ]);
    const held = afterSurfaces(set, plan, false);
    assert.deepStrictEqual(held.areas, { [a1.id]: 'v1' });
    assert.deepStrictEqual(held.areaLists, { [a1.id]: areas(492).datasets });
    const off = { ...set, ...held, protectedAreas: false };
    assert.deepStrictEqual(planSurfaces(off, indexOf([withAreas]), true), {
      add: [],
      remove: [{ product: 'S-122', id: a1.id }]
    });
  });

  it('keeps a unit that has only protected areas once the index drops it', () => {
    const set = { ...s100Set([a1.id, 'z9-1-1']), areas: { 'z9-1-1': 'v0' } };
    const state = setState(set, indexOf([a1]), false, false, true);
    assert.deepStrictEqual(state.missing, []);
  });

  it('drops protected areas that lie outside their unit', () => {
    const result = interpretOpenDataIndex({
      schemaVersion: 1,
      ...indexOf([
        { ...a1, s122: areas(492) },
        { ...b1, s122: areas(492) }
      ])
    });
    assert.ok(result.ok);
    assert.deepStrictEqual(
      result.index.units.map((u) => [u.id, u.s122 !== undefined]),
      [
        [a1.id, true],
        [b1.id, false]
      ]
    );
  });

  it('takes each unit’s surfaces out of its zip with their display scales', () => {
    const set = s100Set([a1.id]);
    const plan = planSurfaces(set, indexOf([a1]), false);
    const surfaces = plan.add.find((s) => s.product === 'S-102');
    assert.deepStrictEqual(
      surfaces?.cells?.map((c) => [c.dataset, c.maximumDisplayScale]),
      [
        ['102ODCXZ9-492-288.h5', 90_000],
        ['102ODCXZ12-3937-2307.h5', 4_000]
      ]
    );
    assert.deepStrictEqual(afterSurfaces(set, plan, false).surfaceLists, {
      [a1.id]: surface('v1').surfaces
    });
  });
});

describe('assembling a chart', () => {
  it('copies only each unit’s own rows and unions the metadata', () => {
    const dir = tmpDir('assemble');
    const a = path.join(dir, 'a.mbtiles');
    const b = path.join(dir, 'b.mbtiles');
    writeMbtiles(a, unitTiles(492, 288, 'v1'), ['DEPARE', 'LNDARE']);
    writeMbtiles(b, unitTiles(493, 288, 'v1'), ['DEPARE', 'SOUNDG'], 'table');
    const overview = path.join(dir, 'o.mbtiles');
    writeMbtiles(
      overview,
      [
        { z: 8, x: 246, row: 111, data: 'overview' },
        { z: 9, x: 492, row: 223, data: 'not an overview row' }
      ],
      ['COALNE']
    );
    const target = path.join(dir, 'charts', 'Open Data Charts', 'Noumea.mbtiles');
    assembleChart({
      kind: 'chart',
      target,
      base: null,
      remove: [],
      add: [
        { tile: { x: 492, y: 288 }, file: a },
        { tile: { x: 493, y: 288 }, file: b }
      ],
      overviews: [overview],
      units: [
        { x: 492, y: 288 },
        { x: 493, y: 288 }
      ],
      name: 'Nouméa (not for navigation)',
      description: 'NOT FOR NAVIGATION.',
      attribution: 'Shom',
      setId: 'noumea'
    });
    const tiles = readTiles(target);
    // 1 + 4 + 16 own tiles per unit, plus the overview tile.
    assert.strictEqual(tiles.size, 21 * 2 + 1);
    assert.strictEqual(tiles.get('9/492/223'), '492-288@v1');
    assert.strictEqual(tiles.get('9/493/223'), '493-288@v1');
    assert.strictEqual(tiles.get('8/246/111'), 'overview');
    assert.ok(![...tiles.values()].some((d) => d.startsWith('buffer')));
    assert.deepStrictEqual(
      fs.readdirSync(path.dirname(target)),
      ['Noumea.mbtiles'],
      'no temporary file is left'
    );

    const meta = readMetadata(target);
    assert.strictEqual(meta.name, 'Nouméa (not for navigation)');
    assert.strictEqual(meta.type, 'S-57');
    assert.strictEqual(meta.format, 'pbf');
    assert.strictEqual(meta.minzoom, '8');
    assert.strictEqual(meta.maxzoom, '11');
    assert.strictEqual(meta.attribution, 'Shom');
    assert.strictEqual(meta.bounds, '165.937500,-22.593726,167.343750,-21.943046');
    assert.deepStrictEqual(
      JSON.parse(meta.coverage),
      [{ minzoom: 9, tiles: ['9/492/288', '9/493/288'] }],
      'both units, opaque from z9'
    );
    const layers = (JSON.parse(meta.json) as { vector_layers: { id: string }[] }).vector_layers;
    assert.deepStrictEqual(
      layers.map((l) => l.id),
      ['COALNE', 'DEPARE', 'LNDARE', 'SOUNDG']
    );

    // The loader reads it like any other chart.
    const reader = new MBTilesReader(target);
    assert.strictEqual(reader.getRawTile(9, 492, 288)?.toString(), '492-288@v1');
    reader.close();
  });

  it('merges the layers of a tile two seas’ overviews both hold', () => {
    const dir = tmpDir('two-seas');
    // One point feature per layer, as geojson-vt gives a tile; x and y in tile extent.
    const tile = (layers: Record<string, number>): Uint8Array =>
      zlib.gzipSync(
        fromGeojsonVt(
          Object.fromEntries(
            Object.entries(layers).map(([name, x]) => [
              name,
              { features: [{ type: 1, geometry: [[x, 100]], tags: { sea: name } }] }
            ])
          )
        )
      );
    const north = path.join(dir, 'north.mbtiles');
    const baltic = path.join(dir, 'baltic.mbtiles');
    writeMbtiles(
      north,
      [
        { z: 4, x: 8, row: 11, data: tile({ OFSPLF: 10, LNDARE: 20 }) },
        { z: 5, x: 16, row: 22, data: tile({ OFSPLF: 30 }) }
      ],
      ['OFSPLF', 'LNDARE'],
      'table'
    );
    writeMbtiles(
      baltic,
      [
        { z: 4, x: 8, row: 11, data: tile({ OFSPLF: 40, WRECKS: 50 }) },
        { z: 5, x: 17, row: 22, data: tile({ WRECKS: 60 }) }
      ],
      ['OFSPLF', 'WRECKS'],
      'table'
    );
    const a = path.join(dir, 'a.mbtiles');
    writeMbtiles(a, unitTiles(492, 288, 'v1'), ['DEPARE']);
    const target = path.join(dir, 'charts', 'Two seas.mbtiles');
    assembleChart({
      kind: 'chart',
      target,
      base: null,
      remove: [],
      add: [{ tile: { x: 492, y: 288 }, file: a }],
      overviews: [north, baltic],
      units: [{ x: 492, y: 288 }],
      name: 'Two seas',
      description: 'NOT FOR NAVIGATION.',
      attribution: 'x',
      setId: 'two-seas'
    });
    const db = new DatabaseSync(target, { readOnly: true });
    const read = (z: number, x: number, row: number): Record<string, number[]> => {
      const found = db
        .prepare(
          'SELECT tile_data AS d FROM tiles WHERE zoom_level = ? AND tile_column = ? AND tile_row = ?'
        )
        .get(z, x, row) as { d: Uint8Array } | undefined;
      assert.ok(found, `${String(z)}/${String(x)}/${String(row)} is in the chart`);
      const vt = new VectorTile(new PbfReader(zlib.gunzipSync(found.d)));
      return Object.fromEntries(
        Object.entries(vt.layers).map(([name, layer]) => [
          name,
          Array.from(
            { length: layer.length },
            (_, i) => layer.feature(i).loadGeometry()[0][0].x
          ).sort((p, q) => p - q)
        ])
      );
    };
    try {
      assert.deepStrictEqual(read(4, 8, 11), { OFSPLF: [10, 40], LNDARE: [20], WRECKS: [50] });
      assert.deepStrictEqual(read(5, 16, 22), { OFSPLF: [30] });
      assert.deepStrictEqual(read(5, 17, 22), { WRECKS: [60] });
    } finally {
      db.close();
    }
  });

  it('replaces only the changed unit’s rows on an update, and removes a unit', () => {
    const dir = tmpDir('update');
    const a1 = path.join(dir, 'a1.mbtiles');
    const b1 = path.join(dir, 'b1.mbtiles');
    const b2 = path.join(dir, 'b2.mbtiles');
    writeMbtiles(a1, unitTiles(492, 288, 'v1'), ['DEPARE']);
    writeMbtiles(b1, unitTiles(493, 288, 'v1'), ['DEPARE']);
    // Version 2 lost its z11 tiles: they must not survive the update.
    writeMbtiles(
      b2,
      unitTiles(493, 288, 'v2', 10).filter((t) => t.z <= 10),
      ['DEPARE', 'BOYLAT']
    );
    const target = path.join(dir, 'Set.mbtiles');
    const labels = { name: 'Set', description: 'd', attribution: null, setId: 'set' };
    const both = [
      { x: 492, y: 288 },
      { x: 493, y: 288 }
    ];
    assembleChart({
      kind: 'chart',
      target,
      base: null,
      remove: [],
      add: [
        { tile: both[0], file: a1 },
        { tile: both[1], file: b1 }
      ],
      overviews: null,
      units: both,
      ...labels
    });
    const before = readTiles(target);

    assembleChart({
      kind: 'chart',
      target,
      base: target,
      remove: [both[1]],
      add: [{ tile: both[1], file: b2 }],
      overviews: null,
      units: both,
      ...labels
    });
    const updated = readTiles(target);
    for (const [key, data] of before) {
      if (data.startsWith('492-288')) {
        assert.strictEqual(updated.get(key), data, `unit a keeps ${key}`);
      }
    }
    const bRows = [...updated.values()].filter((d) => d.startsWith('493-288'));
    assert.strictEqual(bRows.length, 1 + 4);
    assert.ok(bRows.every((d) => d === '493-288@v2'));
    const layers = (
      JSON.parse(readMetadata(target).json) as { vector_layers: { id: string }[] }
    ).vector_layers.map((l) => l.id);
    assert.deepStrictEqual(layers, ['BOYLAT', 'DEPARE']);

    assembleChart({
      kind: 'chart',
      target,
      base: target,
      remove: [both[1]],
      add: [],
      overviews: null,
      units: [both[0]],
      ...labels
    });
    const removed = readTiles(target);
    assert.strictEqual(removed.size, 21);
    assert.ok([...removed.values()].every((d) => d === '492-288@v1'));
    assert.strictEqual(readMetadata(target).bounds?.split(',')[2], '166.640625');
  });

  it('refuses to patch a chart it did not write', () => {
    const dir = tmpDir('foreign');
    const foreign = path.join(dir, 'Foreign.mbtiles');
    writeMbtiles(foreign, unitTiles(1, 1, 'x'), ['A']);
    assert.throws(
      () =>
        assembleChart({
          kind: 'chart',
          target: foreign,
          base: foreign,
          remove: [],
          add: [],
          overviews: null,
          units: [],
          name: 'x',
          description: 'x',
          attribution: null,
          setId: 'x'
        }),
      NotPatchableError
    );
    assert.deepStrictEqual(fs.readdirSync(dir), ['Foreign.mbtiles']);
  });

  it('merges vector layer fields and zoom ranges', () => {
    assert.deepStrictEqual(
      mergeVectorLayers([
        [{ id: 'A', minzoom: 10, maxzoom: 12, fields: { x: 'String' } }],
        [{ id: 'A', minzoom: 9, maxzoom: 15, fields: { y: 'Number' } }]
      ]),
      [{ id: 'A', minzoom: 9, maxzoom: 15, fields: { x: 'String', y: 'Number' } }]
    );
  });
});

describe('set store', () => {
  it('keeps the protected area datasets of a saved S-100 set', () => {
    const store = new OpenDataSetStore(tmpDir('store-areas'));
    const set = store.create('Areas', 's100');
    const dataset = (name: string) => ({
      dataset: name,
      bbox: [166, -23, 167, -22] as [number, number, number, number],
      minimumDisplayScale: 1_500_000,
      optimumDisplayScale: 180_000,
      maximumDisplayScale: 4_000,
      sha256: 'e'.repeat(64)
    });
    const areaLists = {
      'z9-493-288': [dataset('122ODCXZ9-493-288.gml'), dataset('122ODCXZ12-3945-2307.gml')]
    };
    store.save({ ...set, areas: { 'z9-493-288': 'v1' }, areaLists });
    assert.deepStrictEqual(store.get(set.id)?.areaLists, areaLists);
  });

  it('keeps ids safe and fields a newer version wrote', () => {
    const dataDir = tmpDir('store');
    const store = new OpenDataSetStore(dataDir);
    const set = store.create('../../Nouméa lagoon');
    assert.match(set.id, /^[A-Za-z0-9_-]+$/);
    assert.strictEqual(store.create('../../Nouméa lagoon').id, `${set.id}_2`);
    assert.strictEqual(store.get('../etc/passwd'), null);
    const file = path.join(dataDir, 'open-data-sets', `${set.id}.json`);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify({ ...raw, futureField: 42, folder: '../../etc' }));
    const read = store.get(set.id);
    assert.ok(read);
    assert.strictEqual(read.folder, 'Open Data Charts');
    store.save({ ...read, unitIds: ['z9-492-288'] });
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.strictEqual(saved.futureField, 42);
    assert.deepStrictEqual(saved.unitIds, ['z9-492-288']);
    assert.strictEqual(store.acknowledged(), false);
    store.acknowledge();
    assert.strictEqual(store.acknowledged(), true);
  });
});

// ---- Against a local HTTP server ----

interface Served {
  url: string;
  requests: string[];
  files: Map<string, Buffer>;
  /**
   * Paths that fail once mid-body, to test resume, each with the test that
   * tells when the client has kept the bytes sent: breaking off earlier can
   * leave it nothing to resume from.
   */
  breakOnce: Map<string, () => boolean>;
  close: () => Promise<void>;
}

function serve(): Promise<Served> {
  const files = new Map<string, Buffer>();
  const requests: string[] = [];
  const breakOnce = new Map<string, () => boolean>();
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    requests.push(`${url} ${req.headers.range ?? ''}`);
    const body = files.get(url);
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const slice = body.subarray(start);
    res.writeHead(range ? 206 : 200, {
      'Content-Length': String(slice.length),
      ...(range
        ? {
            'Content-Range': `bytes ${String(start)}-${String(body.length - 1)}/${String(body.length)}`
          }
        : {})
    });
    const kept = breakOnce.get(url);
    if (kept) {
      breakOnce.delete(url);
      res.write(slice.subarray(0, Math.floor(slice.length / 2)));
      const poll = setInterval(() => {
        if (kept()) {
          res.destroy();
        }
      }, 5);
      res.on('close', () => {
        clearInterval(poll);
      });
      return;
    }
    res.end(slice);
  });
  // A client reuses an idle connection; the server closing it at the same
  // moment (5 s by default) fails that request. close() ends them all.
  server.keepAliveTimeout = 10 * 60 * 1000;
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: `http://127.0.0.1:${String(port)}`,
        requests,
        files,
        breakOnce,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(() => {
              done();
            });
          })
      });
    });
  });
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('unit cache', () => {
  let server: Served;
  before(async () => {
    server = await serve();
  });
  after(async () => {
    await server.close();
  });

  it('resumes a broken download and checks its SHA-256', async () => {
    const body = crypto.randomBytes(256 * 1024);
    server.files.set('/u.mbtiles', body);
    const cache = new UnitCache(tmpDir('cache'));
    const part = `${cache.file('units', 'z9-1-1', 'v1')}.part`;
    server.breakOnce.set('/u.mbtiles', () => fs.existsSync(part) && fs.statSync(part).size > 0);
    const target = { url: `${server.url}/u.mbtiles`, size: body.length, sha256: sha256(body) };
    const file = await cache.ensure('units', 'z9-1-1', 'v1', target);
    assert.deepStrictEqual(fs.readFileSync(file), body);
    assert.ok(
      server.requests.some((r) => r.includes('bytes=')),
      'the retry resumed by Range'
    );
    assert.ok(fs.existsSync(path.join(cache.root, 'CACHEDIR.TAG')));

    await assert.rejects(
      cache.ensure('units', 'z9-1-2', 'v1', { ...target, sha256: 'c'.repeat(64) }),
      /checksum/
    );
    assert.strictEqual(cache.has('units', 'z9-1-2', 'v1'), false);
    assert.deepStrictEqual(fs.readdirSync(path.join(cache.root, 'units')), ['z9-1-1.v1.mbtiles']);

    assert.deepStrictEqual(cache.prune(new Set()), ['z9-1-1.v1.mbtiles']);
  });

  it('shares one download between callers, and keeps a partial download prune is told to', async () => {
    const body = crypto.randomBytes(64 * 1024);
    server.files.set('/shared.mbtiles', body);
    const before = server.requests.filter((r) => r.startsWith('/shared.mbtiles')).length;
    const dataDir = tmpDir('cache-shared');
    const target = { url: `${server.url}/shared.mbtiles`, size: body.length, sha256: sha256(body) };
    const files = await Promise.all([
      new UnitCache(dataDir).ensure('units', 'z9-2-2', 'v1', target),
      new UnitCache(dataDir).ensure('units', 'z9-2-2', 'v1', target)
    ]);
    assert.strictEqual(files[0], files[1]);
    assert.deepStrictEqual(fs.readFileSync(files[0]), body);
    assert.strictEqual(
      server.requests.filter((r) => r.startsWith('/shared.mbtiles')).length - before,
      1
    );

    const cache = new UnitCache(dataDir);
    fs.writeFileSync(`${cache.file('units', 'z9-2-3', 'v1')}.part`, 'partial');
    const removed = cache.prune(new Set([UnitCache.partKey('units', 'z9-2-3', 'v1')]));
    assert.deepStrictEqual(removed, ['z9-2-2.v1.mbtiles']);
    assert.ok(fs.existsSync(`${cache.file('units', 'z9-2-3', 'v1')}.part`));
  });
});

describe('building a set from a local index', () => {
  let server: Served;
  before(async () => {
    server = await serve();
  });
  after(async () => {
    await server.close();
  });

  it('deletes the full index an earlier version cached, unread', () => {
    const dataDir = tmpDir('full-index');
    const cacheDir = path.join(dataDir, 'open-data-index-cache');
    fs.mkdirSync(cacheDir);
    const full = path.join(cacheDir, 'open-data-index.json');
    fs.writeFileSync(
      full,
      JSON.stringify({ schemaVersion: 1, ...indexOf([unit('z9-492-288', 'v1')]) })
    );
    fs.writeFileSync(
      path.join(cacheDir, 'open-data-index.meta.json'),
      '{"fetchedAt":"2027-01-01"}'
    );
    const manager = new OpenDataIndexManager(dataDir, `${server.url}/slim.json`, () => {});
    const read = mock.method(fs, 'readFileSync');
    try {
      assert.strictEqual(manager.index(), null);
    } finally {
      read.mock.restore();
    }
    assert.deepStrictEqual(
      read.mock.calls.filter((c) => c.arguments[0] === full),
      []
    );
    assert.strictEqual(fs.existsSync(full), false);
  });

  it('takes the units to add as their region files list them, if the versions match', async () => {
    const cells = { url: 'https://example.com/s.s101.zip', sha256: 'c'.repeat(64), size: 7 };
    const full = unit('z9-492-288', 'v2', {
      s101Cells: {
        ...cells,
        cells: [
          {
            dataset: '101ODCXZ9-492-288.000',
            bbox: [166, -22.5, 166.7, -22],
            minimumDisplayScale: 1_500_000,
            optimumDisplayScale: 180_000,
            maximumDisplayScale: 90_000,
            size: 3,
            sha256: 'e'.repeat(64)
          }
        ]
      }
    });
    // While the site deploys, a region file can be older or newer than the slim index.
    const older = unit('z9-493-288', 'v1', { s101Cells: full.s101Cells });
    const newer = unit('z9-494-288', 'v3', { s101Cells: full.s101Cells });
    server.files.set(
      '/lists/open-data-index/new-caledonia.json',
      Buffer.from(JSON.stringify({ schemaVersion: 1, ...indexOf([full, older, newer]) }))
    );
    const manager = new OpenDataIndexManager(
      tmpDir('lists'),
      `${server.url}/lists/slim.json`,
      () => {}
    );
    const slim = indexOf([
      unit('z9-492-288', 'v2', { s101Cells: cells }),
      unit('z9-493-288', 'v2', { s101Cells: cells }),
      unit('z9-494-288', 'v2', { s101Cells: cells })
    ]);
    const signal = new AbortController().signal;
    const index = await manager.withS100Lists(
      slim,
      ['z9-492-288', 'z9-493-288', 'z9-494-288'],
      signal
    );
    assert.deepStrictEqual(index.units, [full, slim.units[1], slim.units[2]]);
  });

  it('reports a region file that is not JSON as damaged', async () => {
    server.files.set('/damaged/open-data-index/new-caledonia.json', Buffer.from('{"units": ['));
    const manager = new OpenDataIndexManager(
      tmpDir('damaged'),
      `${server.url}/damaged/slim.json`,
      () => {}
    );
    const slim = indexOf([unit('z9-492-288', 'v1')]);
    await assert.rejects(
      manager.withS100Lists(slim, ['z9-492-288'], new AbortController().signal),
      { message: 'The Open Data Charts index of new-caledonia is damaged. Try again later.' }
    );
  });

  it('downloads, builds, updates one unit and removes one', async () => {
    const dir = tmpDir('service');
    const dataDir = path.join(dir, 'data');
    const chartPath = path.join(dir, 'charts');
    fs.mkdirSync(chartPath, { recursive: true });
    const publish = (id: string, version: string, rows: TileRow[]): OpenDataUnit => {
      const file = path.join(dir, `${id}.${version}.mbtiles`);
      writeMbtiles(file, rows, ['DEPARE']);
      const body = fs.readFileSync(file);
      const urlPath = `/units/${id}.${version}.mbtiles`;
      server.files.set(urlPath, body);
      return unit(id, version, {
        url: `${server.url}${urlPath}`,
        size: body.length,
        sha256: sha256(body)
      });
    };
    const a1 = publish('z9-492-288', 'v1', unitTiles(492, 288, 'v1'));
    const b1 = publish('z9-493-288', 'v1', unitTiles(493, 288, 'v1'));
    let units = [a1, b1];
    server.files.set('/index.json', Buffer.from('{}'));
    const publishIndex = (): void => {
      server.files.set(
        '/index.json',
        Buffer.from(JSON.stringify({ schemaVersion: 1, ...indexOf(units) }))
      );
    };
    publishIndex();

    const changes: { written?: string; removed?: string }[] = [];
    const odc = new OpenDataCharts({
      dataDir,
      workDir: dataDir,
      indexUrl: `${server.url}/index.json`,
      chartPath: () => chartPath,
      debug: () => {},
      error: () => {},
      mayRunBackground: () => true,
      chartsChanged: (change) => {
        changes.push(change);
        return Promise.resolve();
      }
    });
    const waitForRun = async (id: string): Promise<string> => {
      for (;;) {
        const progress = odc.decorate(odc.sets.get(id) as OpenDataSet).progress;
        if (progress && ['completed', 'failed', 'cancelled'].includes(progress.phase)) {
          assert.strictEqual(progress.phase, 'completed', progress.message);
          return progress.message;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    const created = odc.sets.create('Nouméa');
    const set = { ...created, unitIds: [a1.id, b1.id] };
    odc.sets.save(set);
    assert.throws(() => {
      odc.startBuild(set);
    }, /not for navigation/);
    odc.sets.acknowledge();
    odc.startBuild(set);
    await waitForRun(set.id);
    const chart = path.join(chartPath, 'Open Data Charts', 'Nouméa.mbtiles');
    assert.ok(fs.existsSync(chart));
    assert.deepStrictEqual(changes.pop(), {
      written: path.join('Open Data Charts', 'Nouméa.mbtiles')
    });
    let decorated = odc.decorate(odc.sets.get(set.id) as OpenDataSet);
    assert.strictEqual(decorated.status, 'up_to_date');
    assert.ok(decorated.units.every((u) => u.diskBytes > 0));
    assert.strictEqual(readMetadata(chart).name, 'Nouméa (not for navigation)');

    // A chart built before charts carried a coverage gets one on the next build.
    const db = new DatabaseSync(chart);
    db.exec("DELETE FROM metadata WHERE name = 'coverage'");
    db.close();
    odc.startBuild(odc.sets.get(set.id) as OpenDataSet);
    await waitForRun(set.id);
    assert.ok(readMetadata(chart).coverage);

    // A new version of one unit.
    const b2 = publish('z9-493-288', 'v2', unitTiles(493, 288, 'v2'));
    units = [a1, { ...b2, changes: 'Seamarks updated' }];
    publishIndex();
    await odc.index.refresh();
    decorated = odc.decorate(odc.sets.get(set.id) as OpenDataSet);
    assert.strictEqual(decorated.status, 'update_available');
    assert.deepStrictEqual(
      decorated.updates.map((u) => u.changes),
      ['Seamarks updated']
    );
    server.requests.length = 0;
    odc.startBuild(odc.sets.get(set.id) as OpenDataSet);
    await waitForRun(set.id);
    assert.deepStrictEqual(
      server.requests.filter((r) => r.startsWith('/units/')).map((r) => r.trim()),
      ['/units/z9-493-288.v2.mbtiles'],
      'only the changed unit is downloaded'
    );
    const tiles = readTiles(chart);
    assert.strictEqual(tiles.get('9/493/223'), '493-288@v2');
    assert.strictEqual(tiles.get('9/492/223'), '492-288@v1');
    // The old version of the changed unit is no longer used by any set.
    assert.strictEqual(odc.cache.has('units', b1.id, 'v1'), false);

    // Taking a unit out and applying removes its rows.
    odc.sets.save({ ...(odc.sets.get(set.id) as OpenDataSet), unitIds: [a1.id] });
    odc.startBuild(odc.sets.get(set.id) as OpenDataSet);
    await waitForRun(set.id);
    assert.ok([...readTiles(chart).values()].every((d) => d === '492-288@v1'));
    assert.strictEqual(odc.cache.has('units', b2.id, 'v2'), false);

    // Renaming the set renames its chart.
    const renamed = await odc.rename(odc.sets.get(set.id) as OpenDataSet, 'Lagoon');
    assert.strictEqual(renamed.chartFile, path.join('Open Data Charts', 'Lagoon.mbtiles'));
    assert.ok(!fs.existsSync(chart));
    assert.strictEqual(
      readMetadata(path.join(chartPath, renamed.chartFile)).name,
      'Lagoon (not for navigation)'
    );
  });

  const shadingFixture = async (prefix: string, withSurface = false, withAreas = false) => {
    const dir = tmpDir(prefix);
    const dataDir = path.join(dir, 'data');
    const chartPath = path.join(dir, 'charts');
    fs.mkdirSync(chartPath, { recursive: true });
    const serveFile = (name: string, rows: TileRow[]) => {
      const file = path.join(dir, name);
      writeMbtiles(file, rows, ['DEPARE'], 'table');
      const body = fs.readFileSync(file);
      server.files.set(`/${prefix}/${name}`, body);
      return { url: `${server.url}/${prefix}/${name}`, size: body.length, sha256: sha256(body) };
    };
    const land = serveFile('z9-492-288.v1.mbtiles', unitTiles(492, 288, 'v1'));
    const shade = serveFile('z9-492-288.v1.hillshade.mbtiles', unitTiles(492, 288, 'shade', 12));
    const sea = serveFile('z9-493-288.v1.mbtiles', unitTiles(493, 288, 'v1'));
    const overviewSurface = Buffer.from('not really HDF5: the overview surface');
    const detailSurface = Buffer.from('not really HDF5: a detail surface');
    const surfaceBody = storedZip([
      { name: '102ODCXZ9-493-288.h5', data: overviewSurface },
      { name: '102ODCXZ12-3945-2307.h5', data: detailSurface }
    ]);
    server.files.set(`/${prefix}/z9-493-288.v1.s102.zip`, surfaceBody);
    const surface = {
      url: `${server.url}/${prefix}/z9-493-288.v1.s102.zip`,
      size: surfaceBody.length,
      sha256: sha256(surfaceBody),
      verticalDatum: 23,
      surfaces: [
        {
          dataset: '102ODCXZ9-493-288.h5',
          bbox: unitBounds({ x: 493, y: 288 }),
          minimumDisplayScale: 1_500_000,
          optimumDisplayScale: 180_000,
          maximumDisplayScale: 90_000,
          size: overviewSurface.length,
          sha256: sha256(overviewSurface)
        },
        {
          dataset: '102ODCXZ12-3945-2307.h5',
          bbox: [166.728516, -22.268764, 166.816406, -22.187405] as [
            number,
            number,
            number,
            number
          ],
          minimumDisplayScale: 90_000,
          optimumDisplayScale: 22_000,
          maximumDisplayScale: 4_000,
          size: detailSurface.length,
          sha256: sha256(detailSurface)
        }
      ]
    };
    const overviewBody = Buffer.from('not really ISO 8211: the overview cell');
    const detailBody = Buffer.from('not really ISO 8211: a detail cell');
    const cellBody = storedZip([
      { name: '101ODCXZ9-493-288.000', data: overviewBody },
      { name: '101ODCXZ12-3945-2307.000', data: detailBody }
    ]);
    server.files.set(`/${prefix}/z9-493-288.v1.s101.zip`, cellBody);
    const cell = {
      url: `${server.url}/${prefix}/z9-493-288.v1.s101.zip`,
      size: cellBody.length,
      sha256: sha256(cellBody),
      cells: [
        {
          dataset: '101ODCXZ9-493-288.000',
          bbox: unitBounds({ x: 493, y: 288 }),
          minimumDisplayScale: 1_500_000,
          optimumDisplayScale: 180_000,
          maximumDisplayScale: 90_000,
          size: overviewBody.length,
          sha256: sha256(overviewBody)
        },
        {
          dataset: '101ODCXZ12-3945-2307.000',
          bbox: [166.728516, -22.268764, 166.816406, -22.187405] as [
            number,
            number,
            number,
            number
          ],
          minimumDisplayScale: 90_000,
          optimumDisplayScale: 22_000,
          maximumDisplayScale: 4_000,
          size: detailBody.length,
          sha256: sha256(detailBody)
        }
      ]
    };
    const areaDataset = Buffer.from('<S122:Dataset>not really S-122</S122:Dataset>');
    const detailArea = Buffer.from('<S122:Dataset>a detail dataset</S122:Dataset>');
    const areaBody = storedZip([
      { name: '122ODCXZ9-493-288.gml', data: areaDataset },
      { name: '122ODCXZ12-3945-2307.gml', data: detailArea }
    ]);
    server.files.set(`/${prefix}/z9-493-288.v1.s122.zip`, areaBody);
    const areas = {
      url: `${server.url}/${prefix}/z9-493-288.v1.s122.zip`,
      size: areaBody.length,
      sha256: sha256(areaBody),
      datasets: [
        {
          dataset: '122ODCXZ9-493-288.gml',
          bbox: unitBounds({ x: 493, y: 288 }),
          minimumDisplayScale: 1_500_000,
          optimumDisplayScale: 180_000,
          maximumDisplayScale: 4_000,
          size: areaDataset.length,
          sha256: sha256(areaDataset)
        },
        {
          dataset: '122ODCXZ12-3945-2307.gml',
          bbox: [166.728516, -22.268764, 166.816406, -22.187405] as [
            number,
            number,
            number,
            number
          ],
          minimumDisplayScale: 90_000,
          optimumDisplayScale: 22_000,
          maximumDisplayScale: 4_000,
          size: detailArea.length,
          sha256: sha256(detailArea)
        }
      ]
    };
    const units = [
      unit('z9-492-288', 'v1', { ...land, hillshade: { ...shade, minzoom: 9, maxzoom: 12 } }),
      unit('z9-493-288', 'v1', {
        ...sea,
        ...(withSurface ? { s101Cells: cell, s102Tiles: surface } : {}),
        ...(withAreas ? { s122: areas } : {})
      })
    ];
    server.files.set(
      `/${prefix}/index.json`,
      Buffer.from(JSON.stringify({ schemaVersion: 1, ...indexOf(units.map(slimUnit)) }))
    );
    server.files.set(
      `/${prefix}/open-data-index/new-caledonia.json`,
      Buffer.from(JSON.stringify({ schemaVersion: 1, ...indexOf(units) }))
    );
    const changes: { written?: string; removed?: string }[] = [];
    const notified: { hook?: () => Promise<void> } = {};
    const log: string[] = [];
    const odc = new OpenDataCharts({
      dataDir,
      workDir: dataDir,
      indexUrl: `${server.url}/${prefix}/index.json`,
      chartPath: () => chartPath,
      debug: (...args: unknown[]) => {
        log.push(args.map(String).join(' '));
      },
      error: () => {},
      mayRunBackground: () => true,
      chartsChanged: (change) => {
        changes.push(change);
        return notified.hook?.() ?? Promise.resolve();
      }
    });
    const finish = async (id: string): Promise<{ phase: string; message: string }> => {
      odc.startBuild(odc.sets.get(id) as OpenDataSet);
      for (;;) {
        const progress = odc.decorate(odc.sets.get(id) as OpenDataSet).progress;
        if (progress && ['completed', 'failed', 'cancelled'].includes(progress.phase)) {
          return progress;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    const build = async (id: string): Promise<void> => {
      const progress = await finish(id);
      assert.strictEqual(progress.phase, 'completed', progress.message);
    };
    await odc.index.refresh();
    assert.ok(
      odc.index.index(),
      `index not loaded: ${JSON.stringify(odc.index.getStatus())} ${log.join('; ')}`
    );
    fs.mkdirSync(dataDir, { recursive: true });
    odc.sets.acknowledge();
    // The S-102 folder an earlier version put beside an MBTiles set's chart.
    const addLegacySurfaces = async (id: string): Promise<string> => {
      const set = odc.sets.get(id) as OpenDataSet;
      const relative = path.join(set.folder, set.name);
      const file = path.join(dir, `legacy-${id}.h5`);
      fs.writeFileSync(file, surfaceBody);
      const entry = { product: 'S-102', id: 'z9-493-288' } as const;
      await writeSurfaces(path.join(chartPath, relative), id, [{ ...entry, file }], [entry]);
      odc.sets.save({ ...set, surfaces: { [entry.id]: 'v1' }, surfaceFolder: relative });
      return relative;
    };
    return {
      odc,
      chartPath,
      changes,
      units,
      shade,
      surfaceBody,
      overviewSurface,
      detailSurface,
      cellBody,
      overviewBody,
      detailBody,
      areaBody,
      areaDataset,
      build,
      finish,
      notified,
      addLegacySurfaces
    };
  };

  it('puts the units’ protected areas in the exchange set as S-122, and takes them out when off', async () => {
    const { odc, chartPath, units, areaBody, areaDataset, build } = await shadingFixture(
      'areas',
      true,
      true
    );
    const set = { ...odc.sets.create('Lagoon', 's100'), unitIds: [units[1].id] };
    odc.sets.save(set);
    assert.strictEqual(odc.decorate(set).areaBytes, areaBody.length);
    assert.ok(odc.decorate(set).units.every((u) => u.id !== units[1].id || u.s100));
    await build(set.id);
    const folder = path.join(chartPath, 'Open Data Charts', 'Lagoon_S-100');
    const products = await readExchangeSets(folder);
    const areas = products?.datasets.find((d) => d.product === 'S-122');
    assert.deepStrictEqual(
      areas?.datasets.map((d) => [
        d.file,
        d.notForNavigation,
        d.minimumDisplayScale,
        d.maximumDisplayScale
      ]),
      [
        ['122ODCXZ12-3945-2307.gml', true, 90_000, 4_000],
        ['122ODCXZ9-493-288.gml', true, 1_500_000, 4_000]
      ]
    );
    assert.deepStrictEqual(
      fs.readFileSync(areas?.paths.get('122ODCXZ9-493-288.gml') ?? ''),
      areaDataset
    );
    assert.deepStrictEqual((odc.sets.get(set.id) as OpenDataSet).areas, { [units[1].id]: 'v1' });

    // Rewriting the exchange set for another product keeps the unit's S-122 datasets, which
    // only the saved set lists.
    for (const depths of [false, true]) {
      odc.sets.save({ ...(odc.sets.get(set.id) as OpenDataSet), depths });
      await build(set.id);
      assert.strictEqual(fs.existsSync(path.join(folder, '102ODCXZ9-493-288.h5')), depths);
      assert.ok(fs.existsSync(path.join(folder, '122ODCXZ9-493-288.gml')));
      assert.ok(fs.existsSync(path.join(folder, '122ODCXZ12-3945-2307.gml')));
    }

    odc.sets.save({ ...(odc.sets.get(set.id) as OpenDataSet), protectedAreas: false });
    assert.strictEqual(odc.decorate(odc.sets.get(set.id) as OpenDataSet).status, 'changed');
    await build(set.id);
    assert.ok(!fs.existsSync(path.join(folder, '122ODCXZ9-493-288.gml')));
    assert.ok(!fs.existsSync(path.join(folder, '122ODCXZ12-3945-2307.gml')));
    assert.ok(fs.existsSync(path.join(folder, '102ODCXZ9-493-288.h5')));
    assert.deepStrictEqual(
      (await readExchangeSets(folder))?.datasets.map((d) => d.product),
      ['S-102']
    );
    assert.deepStrictEqual((odc.sets.get(set.id) as OpenDataSet).areas, {});
  });

  it('puts an S-100 set’s cells and surfaces in one exchange set, renames it and takes it out', async () => {
    const {
      odc,
      chartPath,
      changes,
      units,
      surfaceBody,
      overviewSurface,
      detailSurface,
      cellBody,
      overviewBody,
      detailBody,
      build
    } = await shadingFixture('surfaces', true);
    const set = { ...odc.sets.create('Nouméa', 's100'), unitIds: units.map((u) => u.id) };
    odc.sets.save(set);
    let decorated = odc.decorate(set);
    assert.strictEqual(decorated.status, 'not_built');
    assert.strictEqual(decorated.surfaceBytes, surfaceBody.length);
    assert.strictEqual(decorated.selectedBytes, cellBody.length);
    assert.strictEqual(decorated.downloadBytes, cellBody.length + surfaceBody.length);
    assert.deepStrictEqual(
      decorated.units.map((u) => [u.id, u.s100]),
      [
        ['z9-492-288', false],
        ['z9-493-288', true]
      ]
    );
    await build(set.id);

    const folder = path.join('Open Data Charts', 'Nouméa_S-100');
    assert.deepStrictEqual(changes, [{ written: folder, surfaces: true }]);
    assert.ok(!fs.existsSync(path.join(chartPath, 'Open Data Charts', 'Nouméa.mbtiles')));
    const products = await readExchangeSets(path.join(chartPath, folder));
    assert.ok(products);
    assert.deepStrictEqual(
      products.s101?.cells.map((c) => [
        c.name,
        c.notForNavigation,
        c.minimumDisplayScale,
        c.optimumDisplayScale,
        c.maximumDisplayScale,
        c.bounds
      ]),
      [
        [
          '101ODCXZ12-3945-2307',
          true,
          90_000,
          22_000,
          4_000,
          [166.728516, -22.268764, 166.816406, -22.187405]
        ],
        ['101ODCXZ9-493-288', true, 1_500_000, 180_000, 90_000, unitBounds({ x: 493, y: 288 })]
      ]
    );
    assert.deepStrictEqual(
      fs.readFileSync(products.s101?.paths.get('101ODCXZ9-493-288.000') ?? ''),
      overviewBody
    );
    assert.deepStrictEqual(
      fs.readFileSync(products.s101?.paths.get('101ODCXZ12-3945-2307.000') ?? ''),
      detailBody
    );
    const [surfaces] = products.datasets;
    assert.strictEqual(surfaces.product, 'S-102');
    assert.deepStrictEqual(
      surfaces.datasets.map((d) => [
        d.name,
        d.notForNavigation,
        d.minimumDisplayScale,
        d.optimumDisplayScale,
        d.maximumDisplayScale,
        d.bounds
      ]),
      [
        [
          '102ODCXZ12-3945-2307',
          true,
          90_000,
          22_000,
          4_000,
          [166.728516, -22.268764, 166.816406, -22.187405]
        ],
        ['102ODCXZ9-493-288', true, 1_500_000, 180_000, 90_000, unitBounds({ x: 493, y: 288 })]
      ]
    );
    assert.deepStrictEqual(
      fs.readFileSync(surfaces.paths.get('102ODCXZ9-493-288.h5') ?? ''),
      overviewSurface
    );
    assert.deepStrictEqual(
      fs.readFileSync(surfaces.paths.get('102ODCXZ12-3945-2307.h5') ?? ''),
      detailSurface
    );
    decorated = odc.decorate(odc.sets.get(set.id) as OpenDataSet);
    assert.strictEqual(decorated.status, 'up_to_date');
    assert.strictEqual(decorated.surfaceFolder, folder);
    assert.strictEqual(decorated.chartFile, null);

    changes.length = 0;
    const renamed = await odc.rename(odc.sets.get(set.id) as OpenDataSet, 'Lagoon');
    const moved = path.join('Open Data Charts', 'Lagoon_S-100');
    assert.strictEqual(renamed.surfaceFolder, moved);
    assert.ok(!fs.existsSync(path.join(chartPath, folder)));
    assert.deepStrictEqual(changes, [{ written: moved, removed: folder, surfaces: true }]);

    changes.length = 0;
    odc.sets.save({ ...renamed, depths: false });
    decorated = odc.decorate(odc.sets.get(set.id) as OpenDataSet);
    assert.strictEqual(decorated.status, 'changed');
    await build(set.id);
    assert.deepStrictEqual(changes, [{ written: moved, surfaces: true }]);
    const cellsOnly = await readExchangeSets(path.join(chartPath, moved));
    assert.strictEqual(cellsOnly?.s101?.cells.length, 2);
    assert.deepStrictEqual(cellsOnly.datasets, []);
    assert.strictEqual(odc.cache.has('s102', 'z9-493-288', 'v1'), false);

    changes.length = 0;
    odc.sets.save({ ...(odc.sets.get(set.id) as OpenDataSet), unitIds: [] });
    await build(set.id);
    assert.deepStrictEqual(changes, [{ removed: moved, surfaces: true }]);
    assert.ok(!fs.existsSync(path.join(chartPath, moved)));
    const after = odc.sets.get(set.id) as OpenDataSet;
    assert.strictEqual(after.surfaceFolder, null);
    assert.deepStrictEqual([after.cells, after.surfaces], [{}, {}]);
    assert.strictEqual(odc.cache.has('s101', 'z9-493-288', 'v1'), false);
  });

  it('keeps an S-100 set apart from the MBTiles set of its name and from a chart of its folder’s', async () => {
    const { odc, chartPath, units, build, finish } = await shadingFixture('surface-named', true);
    const unitIds = units.map((u) => u.id);
    const charts = path.join(chartPath, 'Open Data Charts');
    const mbtiles = { ...odc.sets.create('Lagoon'), unitIds, terrain: false };
    odc.sets.save(mbtiles);
    await build(mbtiles.id);
    const s100 = { ...odc.sets.create('Lagoon', 's100'), unitIds };
    odc.sets.save(s100);
    await build(s100.id);
    assert.ok(fs.existsSync(path.join(charts, 'Lagoon.mbtiles')));
    assert.ok(fs.existsSync(path.join(charts, 'Lagoon_S-100', 'CATALOG.XML')));

    fs.writeFileSync(path.join(charts, 'Atoll_S-100.pmtiles'), 'theirs');
    const named = { ...odc.sets.create('Atoll', 's100'), unitIds };
    odc.sets.save(named);
    const progress = await finish(named.id);
    assert.strictEqual(progress.phase, 'failed');
    assert.match(progress.message, /A chart named Atoll_S-100\.pmtiles already exists/);
    assert.ok(!fs.existsSync(path.join(charts, 'Atoll_S-100')));
    await assert.rejects(odc.rename(odc.sets.get(s100.id) as OpenDataSet, 'Atoll'), {
      message: /A chart named Atoll_S-100\.pmtiles already exists/
    });
  });

  it('builds no S-100 set while a region file lacks its units', async () => {
    const { odc, units, finish } = await shadingFixture('surface-stale', true);
    server.files.set(
      '/surface-stale/open-data-index/new-caledonia.json',
      Buffer.from(JSON.stringify({ schemaVersion: 1, ...indexOf([]) }))
    );
    const set = { ...odc.sets.create('Reef', 's100'), unitIds: [units[1].id] };
    odc.sets.save(set);
    const progress = await finish(set.id);
    assert.strictEqual(progress.phase, 'failed');
    assert.match(progress.message, /being updated/);
  });

  it('builds an S-100 set whose areas have no cells yet into nothing', async () => {
    const { odc, chartPath, units, finish } = await shadingFixture('surface-none', true);
    const set = { ...odc.sets.create('Reef', 's100'), unitIds: [units[0].id] };
    odc.sets.save(set);
    const progress = await finish(set.id);
    assert.strictEqual(progress.phase, 'completed', progress.message);
    assert.match(progress.message, /None of these areas has S-100 data yet/);
    assert.ok(!fs.existsSync(path.join(chartPath, 'Open Data Charts', 'Reef')));
  });

  it('takes an MBTiles set’s depth surfaces out on its next build', async () => {
    const { odc, chartPath, changes, units, build, addLegacySurfaces } = await shadingFixture(
      'surface-legacy',
      true
    );
    const set = { ...odc.sets.create('Reef'), unitIds: units.map((u) => u.id), terrain: false };
    odc.sets.save(set);
    await build(set.id);
    assert.strictEqual((odc.sets.get(set.id) as OpenDataSet).surfaceFolder, null);
    const folder = await addLegacySurfaces(set.id);
    assert.strictEqual(odc.decorate(odc.sets.get(set.id) as OpenDataSet).status, 'up_to_date');
    changes.length = 0;
    await build(set.id);
    assert.deepStrictEqual(changes, [{ removed: folder, surfaces: true }]);
    assert.ok(!fs.existsSync(path.join(chartPath, folder)));
    assert.strictEqual((odc.sets.get(set.id) as OpenDataSet).surfaceFolder, null);
  });

  it('moves the surfaces on a rename when the chart is gone', async () => {
    const { odc, chartPath, units, build, addLegacySurfaces } = await shadingFixture(
      'surface-rename',
      true
    );
    const set = { ...odc.sets.create('Atoll'), unitIds: units.map((u) => u.id), terrain: false };
    odc.sets.save(set);
    await build(set.id);
    await addLegacySurfaces(set.id);
    const built = odc.sets.get(set.id) as OpenDataSet;
    fs.rmSync(path.join(chartPath, built.chartFile ?? ''));
    const renamed = await odc.rename(built, 'Lagoon');
    assert.strictEqual(renamed.surfaceFolder, path.join('Open Data Charts', 'Lagoon'));
    assert.ok(fs.existsSync(path.join(chartPath, 'Open Data Charts', 'Lagoon', 'CATALOG.XML')));
    assert.ok(!fs.existsSync(path.join(chartPath, 'Open Data Charts', 'Atoll')));
  });

  it('keeps the surface folder a rename moves to from another set’s build', async () => {
    const { odc, chartPath, units, build, finish } = await shadingFixture('surface-race', true);
    const unitIds = units.map((u) => u.id);
    const moving = { ...odc.sets.create('Reef', 's100'), unitIds };
    odc.sets.save(moving);
    await build(moving.id);
    const other = { ...odc.sets.create('Atoll', 's100'), unitIds };
    odc.sets.save(other);
    const renaming = odc.rename(odc.sets.get(moving.id) as OpenDataSet, 'Atoll');
    const progress = await finish(other.id);
    const renamed = await renaming;
    assert.strictEqual(progress.phase, 'failed');
    assert.match(progress.message, /A folder named Atoll_S-100 already exists/);
    assert.strictEqual(renamed.surfaceFolder, path.join('Open Data Charts', 'Atoll_S-100'));
    const folder = path.join(chartPath, 'Open Data Charts', 'Atoll_S-100');
    assert.strictEqual(
      fs.readFileSync(path.join(folder, '.open-data-set'), 'utf8'),
      `${moving.id}\n`
    );
  });

  it('lets go of the shading a rename claimed when the surface folder is taken', async () => {
    const { odc, units, build, finish, addLegacySurfaces } = await shadingFixture(
      'surface-race-shading',
      true
    );
    const unitIds = units.map((u) => u.id);
    const moving = { ...odc.sets.create('Reef'), unitIds };
    odc.sets.save(moving);
    await build(moving.id);
    await addLegacySurfaces(moving.id);
    const other = { ...odc.sets.create('Atoll', 's100'), unitIds };
    odc.sets.save(other);
    // The build holds the surface folder while it downloads: keep it there until the rename is refused.
    const cellPath = '/surface-race-shading/z9-493-288.v1.s101.zip';
    let released = false;
    server.breakOnce.set(cellPath, () => released);
    const building = finish(other.id);
    while (!server.requests.some((r) => r.startsWith(cellPath))) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await assert.rejects(odc.rename(odc.sets.get(moving.id) as OpenDataSet, 'Atoll_S-100'), {
      message: /Another chart set is writing Atoll_S-100\. /
    });
    released = true;
    assert.strictEqual((await building).phase, 'completed');
    // A set that wants the shading the refused rename aimed at can still write it.
    const third = { ...odc.sets.create('Atoll_S-100'), unitIds };
    odc.sets.save(third);
    const progress = await finish(third.id);
    assert.strictEqual(progress.phase, 'completed', progress.message);
  });

  it('takes out the surfaces a build cut short left once depths are off', async () => {
    const { odc, chartPath, units, build } = await shadingFixture('surface-leftover', true);
    const set = { ...odc.sets.create('Reef', 's100'), unitIds: [units[1].id] };
    odc.sets.save(set);
    await build(set.id);
    const built = odc.sets.get(set.id) as OpenDataSet;
    const folder = path.join(chartPath, built.surfaceFolder ?? '');
    fs.writeFileSync(path.join(folder, '.102ODCXZ9-493-288.h5.tmp'), 'half');
    // As if the build had stopped before it recorded the folder.
    odc.sets.save({ ...built, surfaceFolder: null, cells: {}, surfaces: {}, depths: false });
    await build(set.id);
    assert.ok(!fs.existsSync(path.join(folder, '.102ODCXZ9-493-288.h5.tmp')));
    assert.ok(!fs.existsSync(path.join(folder, '102ODCXZ9-493-288.h5')));
    assert.ok(fs.existsSync(path.join(folder, '101ODCXZ9-493-288.000')));
    assert.strictEqual(
      (odc.sets.get(set.id) as OpenDataSet).surfaceFolder,
      path.join('Open Data Charts', 'Reef_S-100')
    );
  });

  it('leaves a surface folder another set marked when a rename finds the chart gone', async () => {
    const { odc, chartPath, units, build, addLegacySurfaces } = await shadingFixture(
      'surface-rename-foreign',
      true
    );
    const set = { ...odc.sets.create('Atoll'), unitIds: units.map((u) => u.id), terrain: false };
    odc.sets.save(set);
    await build(set.id);
    await addLegacySurfaces(set.id);
    const built = odc.sets.get(set.id) as OpenDataSet;
    fs.rmSync(path.join(chartPath, built.chartFile ?? ''));
    const folder = path.join(chartPath, built.surfaceFolder ?? '');
    fs.writeFileSync(path.join(folder, '.open-data-set'), 'another-set\n');
    await odc.rename(built, 'Lagoon');
    assert.ok(fs.existsSync(path.join(folder, 'CATALOG.XML')));
    assert.ok(!fs.existsSync(path.join(chartPath, 'Open Data Charts', 'Lagoon')));
  });

  it('takes a unit’s cells out of its zip and drops the cells a new version no longer has', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfaces-cells-'));
    const folder = path.join(dir, 'Reef');
    const body = (name: string) => Buffer.from(`cell ${name}`);
    const cellOf = (dataset: string, data: Buffer) => ({
      dataset,
      bbox: [166, -22.5, 166.7, -22] as [number, number, number, number],
      minimumDisplayScale: 90_000,
      optimumDisplayScale: 22_000,
      maximumDisplayScale: 4_000,
      sha256: sha256(data)
    });
    const zipOf = (file: string, names: string[]): string => {
      fs.writeFileSync(file, storedZip(names.map((name) => ({ name, data: body(name) }))));
      return file;
    };
    const names = ['101ODCXZ9-493-288.000', '101ODCXZ12-3945-2307.000', '101ODCXZ12-3946-2307.000'];
    const v1 = names.map((n) => cellOf(n, body(n)));
    const entry = { product: 'S-101', id: 'z9-493-288' } as const;
    await writeSurfaces(
      folder,
      'set-1',
      [{ ...entry, file: zipOf(path.join(dir, 'v1.zip'), names), cells: v1 }],
      [{ ...entry, cells: v1 }]
    );
    assert.deepStrictEqual(
      fs
        .readdirSync(folder)
        .filter((n) => n.endsWith('.000'))
        .sort(),
      [...names].sort()
    );
    const v2 = v1.slice(0, 2);
    await writeSurfaces(
      folder,
      'set-1',
      [{ ...entry, file: zipOf(path.join(dir, 'v2.zip'), names.slice(0, 2)), cells: v2 }],
      [{ ...entry, cells: v2 }]
    );
    assert.ok(!fs.existsSync(path.join(folder, names[2])));
    assert.deepStrictEqual(fs.readFileSync(path.join(folder, names[1])), body(names[1]));
    const products = await readExchangeSets(folder);
    assert.deepStrictEqual(products?.s101?.cells.map((c) => c.name).sort(), [
      '101ODCXZ12-3945-2307',
      '101ODCXZ9-493-288'
    ]);

    // The first cell matches, the second does not: neither is left staged.
    const wrong = [v2[0], { ...v2[1], sha256: 'f'.repeat(64) }];
    await assert.rejects(
      writeSurfaces(
        folder,
        'set-1',
        [{ ...entry, file: path.join(dir, 'v2.zip'), cells: wrong }],
        [{ ...entry, cells: wrong }]
      ),
      { message: /does not match the index/ }
    );
    assert.ok(fs.existsSync(path.join(folder, names[1])));
    assert.deepStrictEqual(
      fs.readdirSync(folder).filter((n) => n.endsWith('.tmp')),
      []
    );

    // One unit's cells are staged, the next unit's fail: none of them is left staged.
    const other = { product: 'S-101', id: 'z9-494-288' } as const;
    const otherName = '101ODCXZ9-494-288.000';
    const otherCells = [{ ...cellOf(otherName, body(otherName)), sha256: 'f'.repeat(64) }];
    await assert.rejects(
      writeSurfaces(
        folder,
        'set-1',
        [
          { ...entry, file: path.join(dir, 'v2.zip'), cells: v2 },
          { ...other, file: zipOf(path.join(dir, 'other.zip'), [otherName]), cells: otherCells }
        ],
        [
          { ...entry, cells: v2 },
          { ...other, cells: otherCells }
        ]
      ),
      { message: /does not match the index/ }
    );
    assert.deepStrictEqual(
      fs.readdirSync(folder).filter((n) => n.endsWith('.tmp')),
      []
    );

    // A build stopped after its catalog went in but before the set was saved
    // leaves a list naming the cells that catalog replaced: a unit kept as it is
    // is listed as published, with the cell the newer version added.
    const added = '101ODCXZ12-3947-2307.000';
    const v3 = [...v2, cellOf(added, body(added))];
    await writeSurfaces(
      folder,
      'set-1',
      [
        {
          ...entry,
          file: zipOf(path.join(dir, 'v3.zip'), [...names.slice(0, 2), added]),
          cells: v3
        }
      ],
      [{ ...entry, cells: v3 }]
    );
    await writeSurfaces(folder, 'set-1', [], [{ ...entry, cells: v1 }]);
    const kept = await readExchangeSets(folder);
    assert.deepStrictEqual(kept?.s101?.cells.map((c) => c.name).sort(), [
      '101ODCXZ12-3945-2307',
      '101ODCXZ12-3947-2307',
      '101ODCXZ9-493-288'
    ]);
    assert.deepStrictEqual(fs.readFileSync(path.join(folder, added)), body(added));
  });

  it('publishes no catalog once the build is cancelled', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfaces-cancel-'));
    const folder = path.join(dir, 'Reef');
    const file = path.join(dir, 'surface.h5');
    fs.writeFileSync(file, 'surface');
    const cancelled = (): void => {
      throw new Error('Cancelled');
    };
    await assert.rejects(
      writeSurfaces(
        folder,
        'set-1',
        [{ product: 'S-102', id: 'z9-493-288', file }],
        [{ product: 'S-102', id: 'z9-493-288', built: '2026-12-01' }],
        cancelled
      )
    );
    assert.ok(!fs.existsSync(path.join(folder, 'CATALOG.XML')));
    await writeSurfaces(
      folder,
      'set-1',
      [{ product: 'S-102', id: 'z9-493-288', file }],
      [{ product: 'S-102', id: 'z9-493-288', built: '2026-12-01' }]
    );
    const changed = path.join(dir, 'changed.h5');
    fs.writeFileSync(changed, 'changed surface');
    await assert.rejects(
      writeSurfaces(
        folder,
        'set-1',
        [{ product: 'S-102', id: 'z9-493-288', file: changed }],
        [{ product: 'S-102', id: 'z9-493-288', built: '2026-12-05' }],
        cancelled
      )
    );
    assert.strictEqual(
      fs.readFileSync(path.join(folder, '102ODCXZ9-493-288.h5'), 'utf8'),
      'surface'
    );
    assert.match(fs.readFileSync(path.join(folder, 'CATALOG.XML'), 'utf8'), /2026-12-01/);
    await assert.rejects(writeSurfaces(folder, 'set-1', [], [], cancelled));
    assert.ok(fs.existsSync(path.join(folder, 'CATALOG.XML')));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses to cancel a build once it has recorded a result', async () => {
    const { odc, units, build, finish, notified } = await shadingFixture('surface-commit', true);
    const set = { ...odc.sets.create('Reef'), unitIds: units.map((u) => u.id), terrain: false };
    odc.sets.save(set);
    const refused: boolean[] = [];
    notified.hook = () => {
      refused.push(odc.cancel(set.id));
      return Promise.resolve();
    };
    const progress = await finish(set.id);
    notified.hook = undefined;
    assert.strictEqual(progress.phase, 'completed', progress.message);
    assert.ok(refused.length > 0);
    assert.ok(refused.every((r) => !r));
    await build(set.id);
  });

  it('keeps the chart of a first build cancelled while it is assembled', async () => {
    const { odc, chartPath, units, build } = await shadingFixture('chart-cancel', true);
    const set = { ...odc.sets.create('Reef'), unitIds: units.map((u) => u.id), terrain: false };
    odc.sets.save(set);
    odc.startBuild(set);
    let progress = odc.decorate(set).progress;
    while (progress && !['building', 'completed', 'failed', 'cancelled'].includes(progress.phase)) {
      await new Promise((r) => setImmediate(r));
      progress = odc.decorate(odc.sets.get(set.id) as OpenDataSet).progress;
    }
    // Downloads are done: the chart is being assembled.
    assert.strictEqual(progress?.phase, 'building');
    assert.ok(odc.cancel(set.id));
    while (progress && !['completed', 'failed', 'cancelled'].includes(progress.phase)) {
      await new Promise((r) => setTimeout(r, 20));
      progress = odc.decorate(odc.sets.get(set.id) as OpenDataSet).progress;
    }
    assert.strictEqual(progress?.phase, 'cancelled', progress?.message);
    assert.ok(fs.existsSync(path.join(chartPath, 'Open Data Charts', 'Reef.mbtiles')));
    assert.ok((odc.sets.get(set.id) as OpenDataSet).chartFile);
    await build(set.id);
    assert.ok((odc.sets.get(set.id) as OpenDataSet).chartFile);
  });

  it('carries the surfaces a build cut short left through a rename', async () => {
    const { odc, chartPath, units, build } = await shadingFixture(
      'surface-rename-unrecorded',
      true
    );
    const set = { ...odc.sets.create('Reef', 's100'), unitIds: units.map((u) => u.id) };
    odc.sets.save(set);
    await build(set.id);
    const built = odc.sets.get(set.id) as OpenDataSet;
    const folder = path.join(chartPath, built.surfaceFolder ?? '');
    // As if the build had stopped before it recorded the folder.
    const unrecorded = { ...built, surfaceFolder: null, cells: {}, surfaces: {} };
    odc.sets.save(unrecorded);
    const renamed = await odc.rename(unrecorded, 'Lagoon');
    const moved = path.join(chartPath, 'Open Data Charts', 'Lagoon_S-100');
    assert.ok(!fs.existsSync(folder));
    assert.ok(fs.existsSync(path.join(moved, 'CATALOG.XML')));
    assert.strictEqual(renamed.surfaceFolder, null);
    odc.sets.save({ ...renamed, unitIds: [] });
    await build(set.id);
    assert.ok(!fs.existsSync(moved));
  });

  it('puts the surfaces back when a rename cannot be saved', async () => {
    const { odc, chartPath, units, build, addLegacySurfaces } = await shadingFixture(
      'surface-rename-unsaved',
      true
    );
    const set = { ...odc.sets.create('Reef'), unitIds: units.map((u) => u.id), terrain: false };
    odc.sets.save(set);
    await build(set.id);
    await addLegacySurfaces(set.id);
    const built = odc.sets.get(set.id) as OpenDataSet;
    const charts = path.join(chartPath, 'Open Data Charts');
    const save = odc.sets.save.bind(odc.sets);
    odc.sets.save = () => {
      throw new Error('disk full');
    };
    try {
      await assert.rejects(odc.rename(built, 'Lagoon'), /disk full/);
      fs.rmSync(path.join(chartPath, built.chartFile ?? ''));
      await assert.rejects(odc.rename(built, 'Lagoon'), /disk full/);
    } finally {
      odc.sets.save = save;
    }
    assert.ok(fs.existsSync(path.join(charts, 'Reef', 'CATALOG.XML')));
    assert.ok(!fs.existsSync(path.join(charts, 'Lagoon')));
    assert.ok(!fs.existsSync(path.join(charts, 'Lagoon.mbtiles')));
  });

  it('takes out the surfaces a build cut short left once the set is emptied', async () => {
    const { odc, chartPath, units, build } = await shadingFixture('surface-emptied', true);
    const set = { ...odc.sets.create('Reef', 's100'), unitIds: units.map((u) => u.id) };
    odc.sets.save(set);
    await build(set.id);
    const built = odc.sets.get(set.id) as OpenDataSet;
    const folder = path.join(chartPath, built.surfaceFolder ?? '');
    // As if the build had stopped before it recorded the folder.
    odc.sets.save({ ...built, surfaceFolder: null, cells: {}, surfaces: {}, unitIds: [] });
    await build(set.id);
    assert.ok(!fs.existsSync(folder));
  });

  it('finishes the surfaces a build cut short began', async () => {
    const { odc, chartPath, units, build } = await shadingFixture('surface-resume', true);
    const set = { ...odc.sets.create('Reef', 's100'), unitIds: units.map((u) => u.id) };
    odc.sets.save(set);
    const folder = path.join(chartPath, 'Open Data Charts', 'Reef_S-100');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, '.open-data-set'), `${set.id}\n`);
    fs.writeFileSync(path.join(folder, '.102ODCXZ9-493-288.h5.tmp'), 'half');
    await build(set.id);
    const products = await readExchangeSets(folder);
    assert.deepStrictEqual(
      products?.datasets[0]?.datasets.map((d) => d.name),
      ['102ODCXZ12-3945-2307', '102ODCXZ9-493-288']
    );
    assert.ok(!fs.existsSync(path.join(folder, '.102ODCXZ9-493-288.h5.tmp')));
  });

  it('starts over the folder a build was preparing when it stopped', async () => {
    const { odc, chartPath, units, build } = await shadingFixture('surface-unmarked', true);
    const set = { ...odc.sets.create('Atoll', 's100'), unitIds: units.map((u) => u.id) };
    odc.sets.save(set);
    const charts = path.join(chartPath, 'Open Data Charts');
    const staging = path.join(charts, '.Atoll_S-100.open-data-a1b2c3');
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(staging, '.open-data-set'), `${set.id}\n`);
    // A folder of the same pattern that is not this set's stays as it is.
    const foreign = path.join(charts, '.Atoll_S-100.open-data-mine');
    fs.mkdirSync(foreign);
    fs.writeFileSync(path.join(foreign, 'notes.txt'), 'mine');
    await build(set.id);
    const folder = path.join(charts, 'Atoll_S-100');
    assert.strictEqual(fs.readFileSync(path.join(folder, '.open-data-set'), 'utf8'), `${set.id}\n`);
    assert.ok(!fs.existsSync(staging));
    assert.strictEqual(fs.readFileSync(path.join(foreign, 'notes.txt'), 'utf8'), 'mine');
    assert.deepStrictEqual(
      fs.readdirSync(charts).filter((n) => n.startsWith('.Atoll_S-100.open-data-')),
      ['.Atoll_S-100.open-data-mine']
    );
    const products = await readExchangeSets(folder);
    assert.strictEqual(products?.datasets[0]?.datasets.length, 2);
  });

  for (const [what, files] of [
    ['an empty folder', []],
    ['a folder with an unfinished marker', ['.open-data-set.tmp']],
    ['a folder marked by another set', ['.open-data-set']]
  ] as const) {
    it(`leaves ${what} of the surfaces’ name alone`, async () => {
      const { odc, chartPath, units, finish } = await shadingFixture('surface-foreign', true);
      const set = { ...odc.sets.create('Lagoon', 's100'), unitIds: units.map((u) => u.id) };
      odc.sets.save(set);
      const theirs = path.join(chartPath, 'Open Data Charts', 'Lagoon_S-100');
      fs.mkdirSync(theirs, { recursive: true });
      for (const name of files) {
        fs.writeFileSync(path.join(theirs, name), 'someone-else\n');
      }
      const progress = await finish(set.id);
      assert.strictEqual(progress.phase, 'failed');
      assert.match(progress.message, /A folder named Lagoon_S-100 already exists/);
      assert.deepStrictEqual(fs.readdirSync(theirs).sort(), [...files]);
    });
  }

  it('leaves a folder of the surfaces’ name alone', async () => {
    const { odc, chartPath, units, finish } = await shadingFixture('surface-place', true);
    const set = { ...odc.sets.create('Lagoon', 's100'), unitIds: units.map((u) => u.id) };
    odc.sets.save(set);
    const theirs = path.join(chartPath, 'Open Data Charts', 'Lagoon_S-100');
    fs.mkdirSync(theirs, { recursive: true });
    fs.writeFileSync(path.join(theirs, 'notes.txt'), 'mine');
    const progress = await finish(set.id);
    assert.strictEqual(progress.phase, 'failed');
    assert.match(progress.message, /A folder named Lagoon_S-100 already exists/);
    assert.strictEqual(fs.readFileSync(path.join(theirs, 'notes.txt'), 'utf8'), 'mine');
  });

  it('builds the terrain shading beside the chart, renames it and takes it out', async () => {
    const { odc, chartPath, changes, units, shade, build } = await shadingFixture('shading');
    const set = { ...odc.sets.create('Nouméa'), unitIds: units.map((u) => u.id) };
    odc.sets.save(set);
    assert.strictEqual(odc.decorate(set).shadingBytes, shade.size);
    await build(set.id);

    const shadingFile = path.join('Open Data Charts', 'Nouméa_terrain_shading.mbtiles');
    const shading = path.join(chartPath, shadingFile);
    assert.deepStrictEqual(
      changes.map((c) => c.written),
      [path.join('Open Data Charts', 'Nouméa.mbtiles'), shadingFile]
    );
    const tiles = readTiles(shading);
    assert.strictEqual(tiles.get('12/3936/1791'), '492-288@shade');
    assert.ok([...tiles.values()].every((d) => d === '492-288@shade'));
    const meta = readMetadata(shading);
    assert.strictEqual(meta.format, 'webp');
    assert.strictEqual(meta.type, 'overlay');
    assert.strictEqual(meta.maxzoom, '12');
    assert.strictEqual(meta.name, 'Nouméa terrain shading (not for navigation)');
    assert.strictEqual(meta.coverage, undefined, 'the shading hides nothing beneath it');
    assert.ok(Number(meta.scale) < 250000, 'drawn over the vector chart');
    let decorated = odc.decorate(odc.sets.get(set.id) as OpenDataSet);
    assert.strictEqual(decorated.status, 'up_to_date');
    assert.strictEqual(decorated.shadingFile, shadingFile);

    const renamed = await odc.rename(odc.sets.get(set.id) as OpenDataSet, 'Lagoon');
    assert.strictEqual(
      renamed.shadingFile,
      path.join('Open Data Charts', 'Lagoon_terrain_shading.mbtiles')
    );
    assert.ok(!fs.existsSync(shading));
    assert.strictEqual(odc.cache.has('hillshade', 'z9-492-288', 'v1'), true);

    changes.length = 0;
    odc.sets.save({ ...renamed, terrain: false });
    decorated = odc.decorate(odc.sets.get(set.id) as OpenDataSet);
    assert.strictEqual(decorated.status, 'changed');
    await build(set.id);
    assert.deepStrictEqual(changes, [{ removed: renamed.shadingFile }]);
    assert.ok(!fs.existsSync(path.join(chartPath, renamed.shadingFile ?? '')));
    const after = odc.sets.get(set.id) as OpenDataSet;
    assert.strictEqual(after.shadingFile, null);
    assert.deepStrictEqual(after.shaded, {});
    assert.strictEqual(odc.cache.has('hillshade', 'z9-492-288', 'v1'), false);
  });
  it('names the shading apart from a long-named chart', async () => {
    const { odc, chartPath, units, build } = await shadingFixture('long-name');
    const name = `${'a'.repeat(84)} terrain shading`;
    const set = { ...odc.sets.create(name), unitIds: units.map((u) => u.id) };
    odc.sets.save(set);
    await build(set.id);
    const built = odc.sets.get(set.id) as OpenDataSet;
    assert.notStrictEqual(built.shadingFile, built.chartFile);
    assert.strictEqual(readMetadata(path.join(chartPath, built.chartFile ?? '')).format, 'pbf');
    assert.strictEqual(readMetadata(path.join(chartPath, built.shadingFile ?? '')).format, 'webp');
  });

  it("leaves another chart in the shading's place alone", async () => {
    const { odc, chartPath, units, finish } = await shadingFixture('foreign');
    const folder = path.join(chartPath, 'Open Data Charts');
    fs.mkdirSync(folder, { recursive: true });
    const other = path.join(folder, 'Lagoon_terrain_shading.mbtiles');
    fs.writeFileSync(other, 'another set');
    const set = { ...odc.sets.create('Lagoon'), unitIds: units.map((u) => u.id) };
    odc.sets.save(set);
    const progress = await finish(set.id);
    assert.strictEqual(progress.phase, 'failed');
    assert.match(progress.message, /Lagoon_terrain_shading\.mbtiles already exists/);
    assert.strictEqual(fs.readFileSync(other, 'utf8'), 'another set');
    assert.ok(!fs.existsSync(path.join(folder, 'Lagoon.mbtiles')));
  });

  it('keeps both charts when the shading cannot take the new name', async () => {
    const { odc, chartPath, units, build } = await shadingFixture('rename-clash');
    const set = { ...odc.sets.create('Lagoon'), unitIds: units.map((u) => u.id) };
    odc.sets.save(set);
    await build(set.id);
    const built = odc.sets.get(set.id) as OpenDataSet;
    const folder = path.join(chartPath, 'Open Data Charts');
    fs.writeFileSync(path.join(folder, 'Reef_terrain_shading.mbtiles'), 'another set');
    await assert.rejects(odc.rename(built, 'Reef'), /Reef_terrain_shading\.mbtiles already exists/);
    assert.deepStrictEqual(odc.sets.get(set.id), built);
    assert.ok(fs.existsSync(path.join(chartPath, built.chartFile ?? '')));
    assert.ok(fs.existsSync(path.join(chartPath, built.shadingFile ?? '')));
    assert.ok(!fs.existsSync(path.join(folder, 'Reef.mbtiles')));
  });
  it('never lets the shading take the place of the set’s own chart', async () => {
    const { odc, chartPath, units, build, finish } = await shadingFixture('own-place');
    const set = {
      ...odc.sets.create('Lagoon terrain shading'),
      unitIds: units.map((u) => u.id),
      terrain: false
    };
    odc.sets.save(set);
    await build(set.id);
    const built = odc.sets.get(set.id) as OpenDataSet;
    fs.rmSync(path.join(chartPath, built.chartFile ?? ''));
    const renamed = await odc.rename(built, 'Lagoon');
    assert.strictEqual(renamed.chartFile, built.chartFile);
    // Without shading the chart builds again under the name it kept.
    await build(set.id);
    assert.strictEqual(readMetadata(path.join(chartPath, built.chartFile ?? '')).format, 'pbf');
    odc.sets.save({ ...(odc.sets.get(set.id) as OpenDataSet), terrain: true });
    const progress = await finish(set.id);
    assert.strictEqual(progress.phase, 'failed');
    assert.strictEqual(readMetadata(path.join(chartPath, built.chartFile ?? '')).format, 'pbf');
    assert.match(progress.message, /would replace its chart Lagoon_terrain_shading\.mbtiles/);
  });
});

describe('surface chart deltas', () => {
  const at = (entries: [string, string][]) => new Map(entries);

  it('announces the charts in the folder even when nothing moved', () => {
    const paths = at([
      ['Lagoon', '/c/Lagoon.mbtiles'],
      ['Lagoon-s102', '/c/Lagoon']
    ]);
    assert.deepStrictEqual(surfaceChartsToAnnounce(paths, paths, '/c/Lagoon'), ['Lagoon-s102']);
  });

  it('takes back the identifier a collision freed when another set moves up', () => {
    const before = at([
      ['Lagoon-s102', '/c/Lagoon'],
      ['Lagoon-s102-2', '/c/other/Lagoon']
    ]);
    const after = at([['Lagoon-s102', '/c/other/Lagoon']]);
    assert.deepStrictEqual(surfaceChartsToAnnounce(before, after, undefined).sort(), [
      'Lagoon-s102',
      'Lagoon-s102-2'
    ]);
  });

  it('leaves charts alone that kept their place', () => {
    const before = at([
      ['Harbour', '/c/Harbour.mbtiles'],
      ['Reef-s102', '/c/Reef']
    ]);
    const after = at([
      ['Harbour', '/c/Harbour.mbtiles'],
      ['Reef-s102', '/c/Reef'],
      ['Atoll-s102', '/c/Atoll']
    ]);
    assert.deepStrictEqual(surfaceChartsToAnnounce(before, after, '/c/Atoll'), ['Atoll-s102']);
  });
});
