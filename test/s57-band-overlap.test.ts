import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  Cover,
  bandPieces,
  clipExportFile,
  clipGeometry,
  writeCoverFile
} from '../dist/utils/s57-band-overlap.js';
import { SCAMIN_ZOOM_KEY } from '../dist/utils/vector-tile-shard.js';
import { planTileSources, splitOverlappingBands } from '../dist/utils/s57-converter.js';
import { withWorkerPool } from '../dist/utils/worker-pool.js';

type Ring = [number, number][];

function square(x0: number, y0: number, x1: number, y1: number): Ring {
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
    [x0, y0]
  ];
}

function ringArea(ring: Ring): number {
  let sum = 0;
  for (let i = 0; i + 1 < ring.length; i++) {
    sum += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(sum) / 2;
}

interface Feature {
  type: 'Feature';
  properties: Record<string, unknown>;
  geometry: { type: string; coordinates: unknown };
}

function writeFC(file: string, features: Feature[]): void {
  fs.writeFileSync(file, JSON.stringify({ type: 'FeatureCollection', features }));
}

function readFC(file: string): Feature[] {
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { features: Feature[] }).features;
}

const cover = Cover.fromLonLat([[square(1, 1, 3, 3)]]);

describe('bandPieces', () => {
  it('splits a coarser band where finer bands start within its zooms', () => {
    // Band 3 z8-12, band 4 z10-14, band 5 z12-16; user z9-16.
    assert.deepStrictEqual(bandPieces(3, 9, 16, [3, 4, 5]), [
      { minzoom: 9, maxzoom: 9, finer: [] },
      { minzoom: 10, maxzoom: 11, finer: [4] },
      { minzoom: 12, maxzoom: 12, finer: [4, 5] }
    ]);
  });

  it('leaves the finest band in one piece', () => {
    assert.deepStrictEqual(bandPieces(5, 9, 16, [3, 4, 5]), [
      { minzoom: 12, maxzoom: 16, finer: [] }
    ]);
  });

  it('leaves a band whole when no finer band has coverage', () => {
    assert.deepStrictEqual(bandPieces(3, 9, 16, [3]), [{ minzoom: 9, maxzoom: 12, finer: [] }]);
  });

  it('does not cut bands that reach the same zoom', () => {
    // Band 4 (approach) and band 7 (IENC river) both end at z14.
    assert.deepStrictEqual(bandPieces(4, 9, 16, [4, 7]), [{ minzoom: 10, maxzoom: 14, finer: [] }]);
  });
});

describe('clipGeometry', () => {
  it('cuts the covered part out of an area', () => {
    const left = clipGeometry({ type: 'Polygon', coordinates: [square(0, 0, 2, 2)] }, cover);
    assert.ok(left);
    assert.strictEqual(left.type, 'Polygon');
    const [outer] = left.coordinates as Ring[];
    assert.ok(Math.abs(ringArea(outer) - 3) < 1e-9);
  });

  it('drops an area inside the cover', () => {
    assert.strictEqual(
      clipGeometry({ type: 'Polygon', coordinates: [square(1.5, 1.5, 2.5, 2.5)] }, cover),
      null
    );
  });

  it('keeps a geometry away from the cover as it is', () => {
    const far = { type: 'Polygon', coordinates: [square(5, 5, 6, 6)] };
    assert.strictEqual(clipGeometry(far, cover), far);
  });

  it('drops points inside the cover and keeps the others', () => {
    assert.strictEqual(clipGeometry({ type: 'Point', coordinates: [2, 2] }, cover), null);
    assert.deepStrictEqual(
      clipGeometry(
        {
          type: 'MultiPoint',
          coordinates: [
            [2, 2],
            [0, 0]
          ]
        },
        cover
      ),
      { type: 'Point', coordinates: [0, 0] }
    );
  });

  it('treats a hole in the cover as uncovered', () => {
    const holed = Cover.fromLonLat([[square(0, 0, 4, 4), square(1, 1, 3, 3)]]);
    const p = { type: 'Point', coordinates: [2, 2] };
    assert.strictEqual(clipGeometry(p, holed), p);
  });
});

describe('clipGeometry on lines', () => {
  it('keeps the parts of a line outside the cover', () => {
    const left = clipGeometry(
      {
        type: 'LineString',
        coordinates: [
          [0, 2],
          [4, 2]
        ]
      },
      cover
    );
    assert.ok(left);
    assert.strictEqual(left.type, 'MultiLineString');
    const parts = left.coordinates as [number, number][][];
    assert.deepStrictEqual(
      parts.map((part) => part.map(([lon, lat]) => [lon, Math.round(lat * 1e9) / 1e9])),
      [
        [
          [0, 2],
          [1, 2]
        ],
        [
          [3, 2],
          [4, 2]
        ]
      ]
    );
  });

  it('keeps a line that never enters the cover whole', () => {
    const line = {
      type: 'LineString',
      coordinates: [
        [0, 0],
        [0, 4],
        [4, 4]
      ]
    };
    assert.strictEqual(clipGeometry(line, cover), line);
  });

  it('cuts along the edge the tiles draw, straight in Web Mercator', () => {
    // A diagonal from (0, 50) to (2, 52): straight in Web Mercator, it
    // crosses longitude 1 north of latitude 51.
    const diagonal = Cover.fromLonLat([
      [
        [
          [0, 50],
          [2, 52],
          [0, 52],
          [0, 50]
        ]
      ]
    ]);
    assert.ok(clipGeometry({ type: 'Point', coordinates: [1, 51.005] }, diagonal));
    assert.strictEqual(clipGeometry({ type: 'Point', coordinates: [1, 51.02] }, diagonal), null);
  });

  it('joins covers where the tiles draw their edges crossing', () => {
    // Two triangles whose diagonals cross at longitude 1: straight in Web
    // Mercator they cross north of latitude 51, so the union's lowest point
    // there lies north of it too.
    const crossing = Cover.fromLonLat([
      [
        [
          [0, 50],
          [2, 52],
          [0, 52],
          [0, 50]
        ]
      ],
      [
        [
          [2, 50],
          [2, 52],
          [0, 52],
          [2, 50]
        ]
      ]
    ]);
    assert.strictEqual(crossing.polygons.length, 1);
    assert.ok(clipGeometry({ type: 'Point', coordinates: [1, 51.005] }, crossing));
    assert.strictEqual(clipGeometry({ type: 'Point', coordinates: [1, 51.02] }, crossing), null);
  });
});

describe('clipExportFile', () => {
  let tmp: string;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-band-overlap-'));
  });

  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('cuts each piece by its covers and keeps SCAMIN starts', () => {
    const coverFile = path.join(tmp, 'cover-4.json');
    writeCoverFile(coverFile, [[square(1, 1, 3, 3)]]);
    const file = path.join(tmp, 'BOYLAT__US3XX000.geojson');
    writeFC(file, [
      {
        type: 'Feature',
        properties: { n: 'in' },
        geometry: { type: 'Point', coordinates: [2, 2] }
      },
      {
        type: 'Feature',
        properties: { n: 'out' },
        geometry: { type: 'Point', coordinates: [0, 0] }
      },
      {
        type: 'Feature',
        // Shown from z11 at the equator.
        properties: { n: 'late', SCAMIN: 300000 },
        geometry: { type: 'Point', coordinates: [0.5, 0] }
      }
    ]);
    const low = path.join(tmp, 'z9-9', 'BOYLAT__US3XX000.geojson');
    const high = path.join(tmp, 'z10-12', 'BOYLAT__US3XX000.geojson');
    const counts = clipExportFile({
      file,
      bandMaxzoom: 12,
      pieces: [
        { minzoom: 9, maxzoom: 9, covers: [], out: low },
        { minzoom: 10, maxzoom: 12, covers: [coverFile], out: high }
      ]
    });
    assert.deepStrictEqual(counts, [2, 2]);
    assert.deepStrictEqual(
      readFC(low).map((f) => f.properties.n),
      ['in', 'out']
    );
    assert.deepStrictEqual(
      readFC(high).map((f) => f.properties.n),
      ['out', 'late']
    );
  });

  it('keeps the SCAMIN zoom of the whole feature on what is left of it', () => {
    const coverFile = path.join(tmp, 'cover-north.json');
    writeCoverFile(coverFile, [[square(-1, 1, 1, 61)]]);
    const file = path.join(tmp, 'COALNE__US3YY000.geojson');
    writeFC(file, [
      {
        type: 'Feature',
        properties: { SCAMIN: 300000 },
        geometry: {
          type: 'LineString',
          coordinates: [
            [0, 0],
            [0, 60]
          ]
        }
      }
    ]);
    const out = path.join(tmp, 'z10-12', 'COALNE__US3YY000.geojson');
    clipExportFile({
      file,
      bandMaxzoom: 12,
      pieces: [{ minzoom: 10, maxzoom: 12, covers: [coverFile], out }]
    });
    const [left] = readFC(out);
    // At 60° the line starts at z10; the part left near the equator alone
    // would start at z11.
    assert.strictEqual(left.properties[SCAMIN_ZOOM_KEY], 10);
  });

  it('leaves an export it cannot read to the tiler', () => {
    const file = path.join(tmp, 'DEPARE__US3ZZ000.geojson');
    fs.writeFileSync(file, '{"type":"FeatureCollection","features":[{"type":');
    assert.strictEqual(
      clipExportFile({
        file,
        bandMaxzoom: 12,
        pieces: [{ minzoom: 9, maxzoom: 9, covers: [], out: path.join(tmp, 'broken.geojson') }]
      }),
      null
    );
  });
});

describe('splitOverlappingBands', () => {
  let tmp: string;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-band-split-'));
  });

  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('tiles a coarser band without the area a finer band covers at shared zooms', async () => {
    const dir = path.join(tmp, 'geojson');
    fs.mkdirSync(dir);
    const coverage = (ring: Ring): Feature => ({
      type: 'Feature',
      properties: { CATCOV: 1 },
      geometry: { type: 'Polygon', coordinates: [ring] }
    });
    writeFC(path.join(dir, 'M_COVR__US3AA000.geojson'), [coverage(square(0, 0, 4, 4))]);
    writeFC(path.join(dir, 'M_COVR__US4BB000.geojson'), [coverage(square(1, 1, 3, 3))]);
    writeFC(path.join(dir, 'DEPARE__US3AA000.geojson'), [
      {
        type: 'Feature',
        properties: { DRVAL1: 5 },
        geometry: { type: 'Polygon', coordinates: [square(0, 0, 4, 4)] }
      }
    ]);
    writeFC(path.join(dir, 'DEPARE__US4BB000.geojson'), [
      {
        type: 'Feature',
        properties: { DRVAL1: 2 },
        geometry: { type: 'Polygon', coordinates: [square(1, 1, 3, 3)] }
      }
    ]);
    for (const cell of ['US3AA000', 'US4BB000']) {
      fs.writeFileSync(path.join(dir, `.complete-${cell}`), '');
    }

    const pieces = await withWorkerPool(1, undefined, (pool) =>
      splitOverlappingBands(dir, path.join(tmp, 'split'), 9, 16, pool)
    );
    const sources = planTileSources(dir, 9, 16, pieces)
      .filter((s) => s.layer === 'DEPARE')
      .map((s) => ({ range: `${String(s.minzoom)}-${String(s.maxzoom)}`, files: s.files }))
      .sort((a, b) => a.range.localeCompare(b.range));
    assert.deepStrictEqual(
      sources.map((s) => s.range),
      ['10-12', '10-14', '9-9']
    );
    const shared = sources.find((s) => s.range === '10-12');
    assert.ok(shared);
    const [clipped] = readFC(shared.files[0]);
    const rings = clipped.geometry.coordinates as Ring[];
    // The 4x4 area with the finer cell's 2x2 cut out: an outer ring and a hole.
    assert.strictEqual(rings.length, 2);
    assert.ok(Math.abs(ringArea(rings[0]) - ringArea(rings[1]) - 12) < 1e-9);
  });
});
