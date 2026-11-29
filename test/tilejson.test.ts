import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { ChartProvider } from '../dist/types.js';
import { findCharts } from '../dist/charts-loader.js';
import { tileJson } from '../dist/utils/tilejson.js';

const TILE_URL = 'http://boat.local:3000/signalk/v1/api/resources/charts/c/{z}/{x}/{y}';

const LAYERS = [
  { id: 'DEPARE', minzoom: 9, maxzoom: 17, fields: { DRVAL1: 'Number', DRVAL2: 'Number' } },
  { id: 'BOYLAT', minzoom: 9, maxzoom: 17, fields: { CATLAM: 'Number', COLOUR: 'String' } }
];

function writeChart(dir: string, name: string, metadata: Record<string, string>): void {
  const db = new DatabaseSync(path.join(dir, `${name}.mbtiles`));
  db.exec(`
    CREATE TABLE metadata (name TEXT, value TEXT);
    CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);
  `);
  const insert = db.prepare('INSERT INTO metadata (name, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(metadata)) {
    insert.run(key, value);
  }
  db.close();
}

describe('tileJson', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tilejson-'));
  let charts: Record<string, ChartProvider> = {};

  before(async () => {
    writeChart(dir, 'odc', {
      name: 'Open Data Charts',
      description: 'Not for navigation',
      attribution: '(c) OpenStreetMap contributors',
      format: 'pbf',
      type: 'S-57',
      bounds: '163.8,-25.2,164.5,-24.5',
      minzoom: '9',
      maxzoom: '17',
      json: JSON.stringify({ vector_layers: LAYERS })
    });
    writeChart(dir, 'raster', {
      name: 'Raster',
      format: 'png',
      bounds: '0,0,1,1',
      minzoom: '1',
      maxzoom: '5'
    });
    writeChart(dir, 'pacific', {
      name: 'Across the antimeridian',
      format: 'png',
      bounds: '170,-20,-170,-10',
      minzoom: '1',
      maxzoom: '5'
    });
    const tiles = path.join(dir, 'tiles');
    fs.mkdirSync(tiles);
    fs.writeFileSync(
      path.join(tiles, 'metadata.json'),
      JSON.stringify({
        name: 'Tile folder',
        attribution: '(c) Tile folder makers',
        format: 'pbf',
        bounds: '0,0,1,1',
        json: JSON.stringify({ vector_layers: LAYERS })
      })
    );
    const gdal = path.join(dir, 'gdal');
    fs.mkdirSync(gdal);
    fs.writeFileSync(
      path.join(gdal, 'tilemapresource.xml'),
      `<?xml version="1.0" encoding="utf-8"?>
<TileMap version="1.0.0" tilemapservice="http://tms.osgeo.org/1.0.0">
  <Title>gdal2tiles</Title>
  <BoundingBox minx="0" miny="0" maxx="1" maxy="1"/>
  <TileFormat width="256" height="256" mime-type="image/png" extension="png"/>
  <TileSets profile="global-mercator">
    <TileSet href="1" order="1" units-per-pixel="78271.516964020484"/>
  </TileSets>
</TileMap>
`
    );
    fs.writeFileSync(
      path.join(gdal, 'metadata.json'),
      JSON.stringify({ attribution: '(c) Raster makers' })
    );
    charts = await findCharts(dir);
  });

  after(() => {
    for (const chart of Object.values(charts)) {
      chart._mbtilesHandle?.close();
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('gives a vector chart as a source with every layer and its fields', () => {
    const chart = charts.odc;
    assert.ok(chart);
    assert.deepStrictEqual(tileJson(chart, TILE_URL), {
      tilejson: '3.0.0',
      name: 'Open Data Charts',
      description: 'Not for navigation',
      attribution: '(c) OpenStreetMap contributors',
      tiles: [TILE_URL],
      scheme: 'xyz',
      minzoom: 9,
      maxzoom: 17,
      bounds: [163.8, -25.2, 164.5, -24.5],
      vector_layers: LAYERS
    });
  });

  it('leaves vector_layers out of a raster chart', () => {
    const doc = tileJson(charts.raster, TILE_URL);
    assert.ok(doc);
    assert.strictEqual('vector_layers' in doc, false);
  });

  it('gives a tile folder the layers and attribution of its metadata.json', () => {
    const doc = tileJson(charts.tiles, TILE_URL);
    assert.deepStrictEqual(doc?.vector_layers, LAYERS);
    assert.strictEqual(doc.attribution, '(c) Tile folder makers');
  });

  it('takes the attribution from a metadata.json beside a tilemapresource.xml', () => {
    assert.strictEqual(tileJson(charts.gdal, TILE_URL)?.attribution, '(c) Raster makers');
  });

  it('spans every longitude for a chart across the antimeridian', () => {
    assert.deepStrictEqual(tileJson(charts.pacific, TILE_URL)?.bounds, [-180, -20, 180, -10]);
  });

  it('has none for an online chart, whose tiles come from its own provider', () => {
    const online = { ...charts.raster, _fileFormat: 'online' } as ChartProvider;
    assert.strictEqual(tileJson(online, TILE_URL), null);
  });
});
