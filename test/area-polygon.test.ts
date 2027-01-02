import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  MAX_RING_POINTS,
  normalizeRing,
  ringBbox,
  ringProblem,
  ringTiles,
  type AreaPoint
} from '../dist/utils/area-polygon.js';
import { areaTiles, type AreaBbox } from '../dist/utils/online-area-download.js';

const box = ([west, south, east, north]: AreaBbox): AreaPoint[] => [
  [west, south],
  [east, south],
  [east, north],
  [west, north]
];

function tiles(points: AreaPoint[], zoom: number): string[] {
  return [...areaTiles(normalizeRing(points), zoom, zoom)].map((t) => t.join('/')).sort();
}

describe('ringTiles', () => {
  it('lists the same tiles for a box drawn as a polygon', () => {
    const fiji: AreaBbox = [177.2, -18.2, 178.6, -17.2];
    for (let zoom = 0; zoom <= 12; zoom++) {
      const expected = [...areaTiles(fiji, zoom, zoom)].map((t) => t.join('/')).sort();
      assert.deepStrictEqual(tiles(box(fiji), zoom), expected);
    }
  });

  it('leaves out what a concave shape does not touch', () => {
    // An L at zoom 2, whose tiles are 90 degrees wide.
    const shape: AreaPoint[] = [
      [-170, 70],
      [-170, -60],
      [170, -60],
      [170, -10],
      [-100, -10],
      [-100, 70]
    ];
    assert.deepStrictEqual(
      tiles(shape, 2),
      ['2/0/0', '2/0/1', '2/0/2', '2/1/2', '2/2/2', '2/3/2'].sort()
    );
  });

  it('fills the inside of a shape whose edges are tiles away', () => {
    const columns = [...ringTiles(box([-90, -60, 90, 60]), 6)].map((range) => range.columns);
    assert.ok(columns.length > 10);
    assert.ok(columns.every(([first, last]) => first === 16 && last === 47));
  });

  it('splits a shape across the antimeridian, whichever way its longitudes run on', () => {
    const east = tiles(box([179, -18, 181, -17]), 4);
    assert.deepStrictEqual(east, ['4/0/8', '4/15/8']);
    assert.deepStrictEqual(tiles(box([-181, -18, -179, -17]), 4), east);
    assert.deepStrictEqual(tiles(box([539, -18, 541, -17]), 4), east);
    // At zoom 0 both halves land in the one tile.
    assert.deepStrictEqual(tiles(box([179, -18, 181, -17]), 0), ['0/0/0']);
  });

  it('does not reach past 180° when the shape ends there', () => {
    assert.deepStrictEqual(tiles(box([170, -18, 180, -17]), 4), ['4/15/8']);
  });
});

describe('ringProblem', () => {
  const problem = (points: AreaPoint[]) => ringProblem(normalizeRing(points));

  it('takes a ring with or without its first point repeated, in either direction', () => {
    const ring = box([10, 54, 11, 55]);
    assert.strictEqual(problem(ring), null);
    assert.strictEqual(problem([...ring, ring[0]]), null);
    assert.strictEqual(problem([...ring].reverse()), null);
    assert.strictEqual(normalizeRing([...ring, ring[0]]).length, 4);
  });

  it('refuses too few and too many corners', () => {
    assert.match(problem([]) ?? '', /three corners/);
    assert.match(
      problem([
        [1, 1],
        [2, 2],
        [2, 2],
        [1, 1]
      ]) ?? '',
      /three corners/
    );
    const circle = Array.from({ length: MAX_RING_POINTS + 1 }, (_, i): AreaPoint => {
      const angle = (i / (MAX_RING_POINTS + 1)) * 2 * Math.PI;
      return [Math.cos(angle), Math.sin(angle)];
    });
    assert.match(problem(circle) ?? '', /too many corners/);
    assert.strictEqual(problem(circle.slice(1)), null);
  });

  it('refuses edges that cross, touch or fold back', () => {
    const [a, b, c, d] = box([10, 54, 11, 55]);
    assert.match(problem([a, c, b, d]) ?? '', /cross/);
    assert.match(problem([a, b, c, [10.5, 54]]) ?? '', /cross/);
    assert.match(
      problem([
        [0, 0],
        [2, 0],
        [1, 0]
      ]) ?? '',
      /overlap/
    );
  });

  it('refuses a shape wider than the world', () => {
    assert.match(problem(box([-180, -10, 181, 10])) ?? '', /wider/);
    assert.strictEqual(problem(box([-180, -10, 180, 10])), null);
  });
});

describe('ringBbox', () => {
  it('crosses the antimeridian where the ring does', () => {
    assert.deepStrictEqual(
      ringBbox(normalizeRing(box([175, -20, 185, -10]))),
      [175, -20, -175, -10]
    );
    assert.deepStrictEqual(ringBbox(normalizeRing(box([10, 54, 11, 55]))), [10, 54, 11, 55]);
    assert.deepStrictEqual(
      ringBbox(normalizeRing(box([-180, -10, 180, 10]))),
      [-180, -10, 180, 10]
    );
  });
});
