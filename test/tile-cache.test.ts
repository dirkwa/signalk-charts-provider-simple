/**
 * Tile URLs carry the chart file's version, so a browser keeps a tile for good
 * and still sees a file replaced under the same chart id.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ChartProvider } from '../dist/types.js';
import { serveTileFromMbtiles, serveTileFromPmtiles } from '../dist/index.js';
import { MBTilesReader } from '../dist/utils/mbtiles-reader.js';
import {
  UNVERSIONED_TILE_CACHE_CONTROL,
  VERSIONED_TILE_CACHE_CONTROL,
  tileCaching,
  tileVersion,
  versionedTileUrl,
  type TileRequest
} from '../dist/utils/tile-cache.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, '..', 'test', 'fixtures');
const VECTOR_MBTILES = path.join(FIXTURES, 'test-vector-chart.mbtiles');
const RASTER_MBTILES = path.join(FIXTURES, 'test-chart.mbtiles');
const PLUGIN_VERSION = (
  JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as {
    version: string;
  }
).version;

const chartVersion = (revision: string): string =>
  tileVersion(`${PLUGIN_VERSION}\0${revision}`) ?? '';

describe('tileVersion()', () => {
  it('is a short hash of the revision, the same for the same file', () => {
    const version = tileVersion('5-1024-1800000000000000000');
    assert.match(version ?? '', /^[0-9a-f]{12}$/);
    assert.strictEqual(tileVersion('5-1024-1800000000000000000'), version);
    assert.notStrictEqual(tileVersion('6-1024-1800000000000000000'), version);
    assert.strictEqual(tileVersion(undefined), undefined);
  });
});

describe('versionedTileUrl()', () => {
  it('adds the version as a query parameter, and leaves a chart without one alone', () => {
    const url = '/signalk/v1/api/resources/charts/odc/{z}/{x}/{y}';
    assert.strictEqual(versionedTileUrl(url, 'abc'), `${url}?v=abc`);
    assert.strictEqual(versionedTileUrl(`${url}?style=1`, 'abc'), `${url}?style=1&v=abc`);
    assert.strictEqual(versionedTileUrl(url, undefined), url);
  });
});

describe('tileCaching()', () => {
  const etag = '"abc"';

  it('lets a tile asked for with the current version be kept for good', () => {
    assert.deepStrictEqual(tileCaching('abc', { version: 'abc' }), {
      headers: { 'Cache-Control': VERSIONED_TILE_CACHE_CONTROL, ETag: etag },
      notModified: false
    });
  });

  it('has a tile asked for without the version, or with an old one, checked again', () => {
    for (const request of [{}, { version: 'old' }] as TileRequest[]) {
      assert.deepStrictEqual(tileCaching('abc', request), {
        headers: { 'Cache-Control': UNVERSIONED_TILE_CACHE_CONTROL, ETag: etag },
        notModified: false
      });
    }
  });

  it('answers a copy with the current ETag as not modified', () => {
    // `*` matches any tile the chart has; a missing one is a 404 before this is asked.
    for (const ifNoneMatch of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
      assert.strictEqual(tileCaching('abc', { ifNoneMatch }).notModified, true, ifNoneMatch);
    }
    // A `*` inside another quoted tag is part of that tag.
    for (const ifNoneMatch of ['"other"', '', 'abc', '"old,*,tag"']) {
      assert.strictEqual(tileCaching('abc', { ifNoneMatch }).notModified, false, ifNoneMatch);
    }
  });

  it('has a chart without a version checked again, with no ETag of its own', () => {
    assert.deepStrictEqual(tileCaching(undefined, { version: 'abc', ifNoneMatch: etag }), {
      headers: { 'Cache-Control': UNVERSIONED_TILE_CACHE_CONTROL },
      notModified: false
    });
  });
});

interface Answer {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

type Serve = typeof serveTileFromMbtiles | typeof serveTileFromPmtiles;

function answer(
  chart: ChartProvider,
  tile: number[],
  request: TileRequest,
  serve: Serve = serveTileFromMbtiles
): Promise<Answer> {
  const [z = 0, x = 0, y = 0] = tile;
  return new Promise((resolve) => {
    let status = 0;
    let headers: Record<string, string> = {};
    const res = {
      writeHead: (code: number, sent?: Record<string, string>) => {
        status = code;
        headers = sent ?? {};
        return res;
      },
      end: (body?: unknown) => {
        resolve({ status, headers, body });
      },
      sendStatus: (code: number) => {
        resolve({ status: code, headers: {}, body: undefined });
      }
    };
    void serve(res as unknown as Parameters<Serve>[0], chart, z, x, y, request);
  });
}

describe('serveTileFromMbtiles() caching', () => {
  const revision = '5-1024-1800000000000000000';
  const version = chartVersion(revision);
  const etag = `"${version}"`;
  let vector!: MBTilesReader;
  let raster!: MBTilesReader;
  const chart = (reader: MBTilesReader, format: string, rev?: string): ChartProvider =>
    ({
      identifier: 'test',
      format,
      _fileFormat: 'mbtiles',
      _mbtilesHandle: reader,
      _revision: rev
    }) as unknown as ChartProvider;

  before(() => {
    vector = new MBTilesReader(VECTOR_MBTILES);
    raster = new MBTilesReader(RASTER_MBTILES);
  });

  after(() => {
    vector.close();
    raster.close();
  });

  it('serves a tile asked for with the version to be kept for good', async () => {
    const got = await answer(chart(vector, 'pbf', revision), [2, 0, 1], { version });
    assert.strictEqual(got.status, 200);
    assert.strictEqual(got.headers['Cache-Control'], VERSIONED_TILE_CACHE_CONTROL);
    assert.strictEqual(got.headers.ETag, etag);
    assert.deepStrictEqual(got.body, vector.getTile(2, 0, 1)?.data);
  });

  it('serves a tile asked for without the version to be checked again', async () => {
    const got = await answer(chart(vector, 'pbf', revision), [2, 0, 1], {});
    assert.strictEqual(got.status, 200);
    assert.strictEqual(got.headers['Cache-Control'], UNVERSIONED_TILE_CACHE_CONTROL);
    assert.strictEqual(got.headers.ETag, etag);
  });

  it('answers a current copy with 304 and no body', async () => {
    for (const [request, cacheControl] of [
      [{ ifNoneMatch: etag }, UNVERSIONED_TILE_CACHE_CONTROL],
      [{ version, ifNoneMatch: etag }, VERSIONED_TILE_CACHE_CONTROL]
    ] as [TileRequest, string][]) {
      const got = await answer(chart(vector, 'pbf', revision), [2, 0, 1], request);
      assert.strictEqual(got.status, 304);
      assert.strictEqual(got.body, undefined);
      assert.strictEqual(got.headers.ETag, etag);
      assert.strictEqual(got.headers['Cache-Control'], cacheControl);
    }
  });

  it('keeps a missing tile a 404, whatever ETag the client sends', async () => {
    for (const ifNoneMatch of [etag, '*']) {
      const got = await answer(chart(vector, 'pbf', revision), [3, 7, 7], { version, ifNoneMatch });
      assert.strictEqual(got.status, 404, ifNoneMatch);
    }
  });

  it('has a tile asked for with an old version checked again', async () => {
    const got = await answer(chart(vector, 'pbf', revision), [2, 0, 1], {
      version: chartVersion('4-1024-1700000000000000000')
    });
    assert.strictEqual(got.status, 200);
    assert.strictEqual(got.headers['Cache-Control'], UNVERSIONED_TILE_CACHE_CONTROL);
    assert.strictEqual(got.headers.ETag, etag);
  });

  it('gives a PMTiles tile the same headers, beside its own', async () => {
    const stored = Buffer.from([0x1f, 0x8b, 1, 2]);
    const pmtiles = {
      identifier: 'test',
      format: 'pbf',
      _fileFormat: 'pmtiles',
      _revision: revision,
      _pmtilesHandle: {
        getTile: () =>
          Promise.resolve({
            data: stored,
            headers: { 'Content-Type': 'application/x-protobuf', 'Content-Encoding': 'gzip' }
          })
      }
    } as unknown as ChartProvider;
    const got = await answer(pmtiles, [2, 0, 1], { version }, serveTileFromPmtiles);
    assert.strictEqual(got.status, 200);
    const current = await answer(pmtiles, [2, 0, 1], { ifNoneMatch: etag }, serveTileFromPmtiles);
    assert.strictEqual(current.status, 304);
    const missing = {
      ...pmtiles,
      _pmtilesHandle: { getTile: () => Promise.resolve(null) }
    } as unknown as ChartProvider;
    const absent = await answer(missing, [2, 0, 1], { ifNoneMatch: etag }, serveTileFromPmtiles);
    assert.strictEqual(absent.status, 404);
    assert.deepStrictEqual(got.body, stored);
    assert.deepStrictEqual(got.headers, {
      'Content-Type': 'application/x-protobuf',
      'Content-Encoding': 'gzip',
      'Cache-Control': VERSIONED_TILE_CACHE_CONTROL,
      ETag: etag
    });
  });

  it('gives a raster tile synthesized for a hole the same headers', async () => {
    let hole: number[] | undefined;
    for (let z = 0; z <= 3 && !hole; z++) {
      for (let x = 0; x < 2 ** z && !hole; x++) {
        for (let y = 0; y < 2 ** z && !hole; y++) {
          if (!raster.getTile(z, x, y)) {
            const got = await answer(chart(raster, 'png', revision), [z, x, y], { version });
            if (got.status === 200) {
              hole = [z, x, y];
              assert.strictEqual(got.headers['Cache-Control'], VERSIONED_TILE_CACHE_CONTROL);
              assert.strictEqual(got.headers.ETag, etag);
            }
          }
        }
      }
    }
    assert.ok(hole, 'the fixture should have a hole the route fills');
  });

  it('serves a chart without a revision to be checked again, with no ETag', async () => {
    const got = await answer(chart(vector, 'pbf'), [2, 0, 1], { version });
    assert.strictEqual(got.status, 200);
    assert.strictEqual(got.headers['Cache-Control'], UNVERSIONED_TILE_CACHE_CONTROL);
    assert.strictEqual(got.headers.ETag, undefined);
  });
});
