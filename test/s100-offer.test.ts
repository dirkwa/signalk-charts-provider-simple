/**
 * The `chartsProviderS100` offer: peer plugins read the S-100 charts served
 * here, with the paths of their files, and hear when they change.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';

import type { ChartProvider } from '../dist/types.js';
import { S100ChangeHub, s100ChartsOf } from '../dist/utils/s100-offer.js';

const s101Chart = {
  name: 'Set',
  bounds: [1, 2, 3, 4],
  _s101: {
    root: '/charts/set',
    cells: [
      {
        name: '101AA00CELL',
        edition: 1,
        update: 1,
        bounds: [1, 2, 3, 4],
        notForNavigation: true,
        files: ['101AA00CELL.000', '101AA00CELL.001']
      }
    ],
    paths: new Map([
      ['101AA00CELL.000', '/charts/set/S-101/101AA00CELL.000'],
      ['101AA00CELL.001', '/charts/set/S-101/101AA00CELL.001']
    ])
  }
} as unknown as ChartProvider;

const s104Chart = {
  name: 'Levels',
  _datasets: {
    product: 'S-104',
    root: '/charts/levels',
    datasets: [
      {
        name: '104TCSK_A',
        edition: 1,
        update: 0,
        bounds: [1, 2, 3, 4],
        notForNavigation: false,
        file: '104TCSK_A.h5'
      }
    ],
    paths: new Map([['104TCSK_A.h5', '/charts/levels/104TCSK_A.h5']]),
    instants: ['2026-12-21T00:00:00Z', '2026-12-21T01:00:00Z']
  }
} as unknown as ChartProvider;

const tiled = { name: 'Raster', _fileFormat: 'mbtiles' } as unknown as ChartProvider;

describe('chartsProviderS100', () => {
  it('lists only the S-100 charts served at the time of the call, with absolute file paths', () => {
    let charts: Record<string, ChartProvider> = {};
    const offer = s100ChartsOf(() => charts, new S100ChangeHub());
    assert.deepStrictEqual(offer.charts(), []);

    charts = { set: s101Chart, 'levels-s104': s104Chart, raster: tiled };
    const listed = offer.charts();
    assert.deepStrictEqual(
      listed.map((c) => [c.id, c.product]),
      [
        ['set', 'S-101'],
        ['levels-s104', 'S-104']
      ]
    );
    const [s101, s104] = listed;
    assert.deepStrictEqual(s101.cells?.[0].paths, [
      '/charts/set/S-101/101AA00CELL.000',
      '/charts/set/S-101/101AA00CELL.001'
    ]);
    assert.strictEqual(s101.cells[0].notForNavigation, true);
    assert.strictEqual(s104.datasets?.[0].path, '/charts/levels/104TCSK_A.h5');
    assert.deepStrictEqual(s104.instants, ['2026-12-21T00:00:00Z', '2026-12-21T01:00:00Z']);

    // A copy: a reader changing it changes nothing served.
    s101.cells[0].bounds[0] = 99;
    s104.instants?.pop();
    assert.strictEqual(offer.charts()[0].cells?.[0].bounds[0], 1);
    assert.strictEqual(offer.charts()[1].instants?.length, 2);
  });

  it('tells listeners what changed until they unsubscribe, past a failing listener', () => {
    const hub = new S100ChangeHub();
    const offer = s100ChartsOf(() => ({}), hub);
    const heard: (string | undefined)[] = [];
    offer.onChange(() => {
      throw new Error('broken reader');
    });
    const unsubscribe = offer.onChange((id) => heard.push(id));
    hub.notify('set');
    hub.notify();
    unsubscribe();
    hub.notify('later');
    assert.deepStrictEqual(heard, ['set', undefined]);
  });
});
