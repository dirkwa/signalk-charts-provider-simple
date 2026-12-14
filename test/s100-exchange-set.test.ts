import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readExchangeSet, readExchangeSets, setBounds } from '../dist/utils/s100-exchange-set.js';
import { closeChartHandle, findCharts } from '../dist/charts-loader.js';
import { writeS111 } from '@dirkwa/s-100/s111';
import { DataDynamicity } from '@dirkwa/s-100/time-series-write';

const FIXTURE = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'test-chart.mbtiles');
import { scanAllFolders, scanChartsRecursively } from '../dist/utils/file-scanner.js';

interface Entry {
  file: string;
  edition?: number;
  update?: number;
  product?: string;
  bounds?: [number, number, number, number];
  optimum?: number;
  temporal?: [string, string];
}

const dataset = (e: Entry): string => {
  const box = e.bounds
    ? `<S100XC:boundingBox>
        <gex:westBoundLongitude><gco:Decimal>${String(e.bounds[0])}</gco:Decimal></gex:westBoundLongitude>
        <gex:eastBoundLongitude><gco:Decimal>${String(e.bounds[2])}</gco:Decimal></gex:eastBoundLongitude>
        <gex:southBoundLatitude><gco:Decimal>${String(e.bounds[1])}</gco:Decimal></gex:southBoundLatitude>
        <gex:northBoundLatitude><gco:Decimal>${String(e.bounds[3])}</gco:Decimal></gex:northBoundLatitude>
      </S100XC:boundingBox>`
    : '';
  const scales =
    e.optimum !== undefined
      ? `<S100XC:dataCoverage><S100XC:optimumDisplayScale>${String(e.optimum)}</S100XC:optimumDisplayScale></S100XC:dataCoverage>`
      : '';
  const temporal = e.temporal
    ? `<S100XC:temporalExtent><S100XC:timeInstantBegin>${e.temporal[0]}</S100XC:timeInstantBegin><S100XC:timeInstantEnd>${e.temporal[1]}</S100XC:timeInstantEnd></S100XC:temporalExtent>`
    : '';
  return `<S100XC:S100_DatasetDiscoveryMetadata>
      <S100XC:fileName>${e.file}</S100XC:fileName>
      <S100XC:purpose>newEdition</S100XC:purpose>
      <S100XC:notForNavigation>false</S100XC:notForNavigation>
      <S100XC:editionNumber>${String(e.edition ?? 1)}</S100XC:editionNumber>
      <S100XC:updateNumber>${String(e.update ?? 0)}</S100XC:updateNumber>
      <S100XC:issueDate>2025-05-13</S100XC:issueDate>
      ${box}
      <S100XC:productSpecification><S100XC:productIdentifier>${e.product ?? 'S-101'}</S100XC:productIdentifier></S100XC:productSpecification>
      ${scales}
      ${temporal}
      <S100XC:navigationPurpose>port</S100XC:navigationPurpose>
    </S100XC:S100_DatasetDiscoveryMetadata>`;
};

/** One `datasetDiscoveryMetadata` wrapper per group of entries. */
const catalog = (...groups: Entry[][]): string => `<?xml version="1.0" encoding="UTF-8"?>
<S100XC:S100_ExchangeCatalogue xmlns:S100XC="http://www.iho.int/s100/xc/5.2" xmlns:gco="http://standards.iso.org/iso/19115/-3/gco/1.0" xmlns:gex="http://standards.iso.org/iso/19115/-3/gex/1.0">
  ${groups
    .map(
      (entries) =>
        `<S100XC:datasetDiscoveryMetadata>${entries.map(dataset).join('\n')}</S100XC:datasetDiscoveryMetadata>`
    )
    .join('\n')}
</S100XC:S100_ExchangeCatalogue>`;

const A = '101AA00AAAAAAAAA';
const B = '101AA00BBBBBBBBB';

/** Writes the set under `dir/S100_ROOT` and creates every file its entries name. */
function writeSet(dir: string, entries: Entry[], ...moreWrappers: Entry[][]): void {
  const root = path.join(dir, 'S100_ROOT');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'CATALOG.XML'), catalog(entries, ...moreWrappers));
  for (const e of [entries, ...moreWrappers].flat()) {
    const rel = e.file.replace(/^file:\/?/, '');
    if (!rel.startsWith('..')) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), 'cell');
    }
  }
}

const S = '102AA0012345N01234W';
const T = '102AA0012346N01234W';

const surfaceFile = (name: string, edition: number): string =>
  `file:/S-102/DATASET_FILES/AA00/${name}/${String(edition)}/${name}.h5`;

const cellFile = (name: string, edition: number, ext: string): string =>
  `file:/S-101/DATASET_FILES/AA00/${name}/${String(edition)}/${name}.${ext}`;

describe('S-100 exchange sets', () => {
  let tmp: string;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's101-set-'));
  });

  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads cells with their update chain, bounds and scales', async () => {
    const dir = path.join(tmp, 'harbour');
    writeSet(dir, [
      { file: cellFile(A, 2, '000'), edition: 2, bounds: [-72, 46, -71.5, 46.5], optimum: 12000 },
      { file: cellFile(A, 2, '001'), edition: 2, update: 1 },
      { file: cellFile(A, 2, '002'), edition: 2, update: 2 },
      { file: cellFile(B, 1, '000'), bounds: [-71.5, 46.2, -71, 47] }
    ]);
    const set = await readExchangeSet(dir);
    assert.ok(set);
    assert.deepStrictEqual(
      set.cells.map((c) => [c.name, c.edition, c.update, c.files]),
      [
        [A, 2, 2, [`${A}.000`, `${A}.001`, `${A}.002`]],
        [B, 1, 0, [`${B}.000`]]
      ]
    );
    assert.strictEqual(set.cells[0].optimumDisplayScale, 12000);
    assert.deepStrictEqual(setBounds(set.cells), [-72, 46, -71, 47]);
    assert.strictEqual(
      set.paths.get(`${A}.001`),
      path.join(dir, 'S100_ROOT', 'S-101', 'DATASET_FILES', 'AA00', A, '2', `${A}.001`)
    );
  });

  it('gives a set with a cell across the antimeridian every longitude', async () => {
    const dir = path.join(tmp, 'antimeridian');
    writeSet(dir, [
      { file: cellFile(A, 1, '000'), bounds: [170, -10, -170, 10] },
      { file: cellFile(B, 1, '000'), bounds: [175, -5, 179, 5] }
    ]);
    const set = await readExchangeSet(dir);
    assert.ok(set);
    assert.deepStrictEqual(setBounds(set.cells), [-180, -10, 180, 10]);
  });

  it('keeps only the newest edition and stops an update chain at a gap', async () => {
    const dir = path.join(tmp, 'editions');
    writeSet(dir, [
      { file: cellFile(A, 1, '000'), edition: 1, bounds: [0, 0, 1, 1] },
      { file: cellFile(A, 1, '001'), edition: 1, update: 1 },
      { file: cellFile(A, 2, '000'), edition: 2, bounds: [0, 0, 1, 1] },
      { file: cellFile(A, 2, '001'), edition: 2, update: 1 },
      { file: cellFile(A, 2, '003'), edition: 2, update: 3 }
    ]);
    const set = await readExchangeSet(dir);
    assert.ok(set);
    assert.deepStrictEqual(set.cells[0].files, [`${A}.000`, `${A}.001`]);
    assert.strictEqual(set.cells[0].edition, 2);
    assert.strictEqual(set.cells[0].update, 1);
    assert.strictEqual(set.paths.has(`${A}.003`), false);
  });

  it('leaves out other products and paths outside the set', async () => {
    const dir = path.join(tmp, 'mixed');
    writeSet(dir, [
      { file: cellFile(A, 1, '000'), bounds: [0, 0, 1, 1] },
      { file: 'file:/S-102/DATASET_FILES/102AA00X.h5', product: 'S-102', bounds: [0, 0, 1, 1] },
      { file: `file:/../${B}.000`, bounds: [0, 0, 1, 1] }
    ]);
    const set = await readExchangeSet(dir);
    assert.ok(set);
    assert.deepStrictEqual(
      set.cells.map((c) => c.name),
      [A]
    );
  });

  it('is no set without S-101 cells or HDF5 datasets, or without a catalog', async () => {
    const s102 = path.join(tmp, 's102-only');
    writeSet(s102, [
      { file: 'file:/S-102/DATASET_FILES/102AA00X.h5', product: 'S-102', bounds: [0, 0, 1, 1] }
    ]);
    assert.strictEqual(await readExchangeSet(s102), null);
    assert.deepStrictEqual(
      (await readExchangeSets(s102))?.datasets.map((set) => set.product),
      ['S-102']
    );
    const other = path.join(tmp, 's128-only');
    writeSet(other, [
      { file: 'file:/S-128/DATASET_FILES/12800PM1.gml', product: 'S-128', bounds: [0, 0, 1, 1] }
    ]);
    assert.strictEqual(await readExchangeSets(other), null);
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    assert.strictEqual(await readExchangeSet(plain), null);
  });

  it('reads the datasets of every datasetDiscoveryMetadata wrapper', async () => {
    const dir = path.join(tmp, 'wrappers');
    writeSet(
      dir,
      [{ file: cellFile(A, 1, '000'), bounds: [0, 0, 1, 1] }],
      [{ file: cellFile(B, 1, '000'), bounds: [1, 0, 2, 1] }]
    );
    const set = await readExchangeSet(dir);
    assert.deepStrictEqual(
      set?.cells.map((c) => c.name),
      [A, B]
    );
  });

  it('is no set when the catalog is empty', async () => {
    const dir = path.join(tmp, 'blank');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'CATALOG.XML'), '   \n');
    assert.strictEqual(await readExchangeSet(dir), null);
  });

  it('reads the newest edition and update of each S-102 surface', async () => {
    const dir = path.join(tmp, 'surfaces');
    writeSet(dir, [
      { file: surfaceFile(S, 15), edition: 15, product: 'S-102', bounds: [0, 0, 1, 1] },
      { file: surfaceFile(S, 16), edition: 16, product: 'S-102', bounds: [0, 0, 2, 1] },
      { file: surfaceFile(T, 1), product: 'S-102' },
      { file: cellFile(A, 1, '000'), bounds: [0, 0, 1, 1] }
    ]);
    const products = await readExchangeSets(dir);
    const s102 = products?.datasets.find((set) => set.product === 'S-102');
    assert.ok(products?.s101 && s102);
    assert.deepStrictEqual(
      s102.datasets.map((d) => [d.name, d.edition, d.file, d.bounds]),
      [[S, 16, `${S}.h5`, [0, 0, 2, 1]]],
      'the surface without a bounding box is left out'
    );
    assert.strictEqual(
      s102.paths.get(`${S}.h5`),
      path.join(dir, 'S100_ROOT', 'S-102', 'DATASET_FILES', 'AA00', S, '16', `${S}.h5`)
    );
    assert.deepStrictEqual(
      products.s101.cells.map((c) => c.name),
      [A]
    );
  });

  it('serves the water levels and currents of a set as a chart each', async () => {
    const base = path.join(tmp, 'charts-forecasts');
    const level = '104AA0012345N01234W_DCF2_Hydrodynamic_model_forecast';
    const current = '111AA0012345N01234W_DCF3_Hydrodynamic_model_forecast';
    writeSet(path.join(base, 'harbour'), [
      { file: cellFile(A, 1, '000'), bounds: [0, 0, 1, 1] },
      {
        file: `file:/S-104/DATASET_FILES/AA00/${level}/553/${level}.h5`,
        product: 'S-104',
        edition: 553,
        bounds: [0, 0, 0.5, 0.5],
        temporal: ['2025-11-17T06:15:00Z', '2025-11-19T06:00:00Z']
      },
      {
        file: `file:/S-111/DATASET_FILES/AA00/${current}/723/${current}.h5`,
        product: 'S-111',
        edition: 723,
        bounds: [0.5, 0.5, 1, 1]
      },
      { file: `file:/S-111/DATASET_FILES/AA00/${level}.h5`, product: 'S-111', bounds: [0, 0, 1, 1] }
    ]);
    const charts = await findCharts(base);
    assert.deepStrictEqual(Object.keys(charts).sort(), ['harbour', 'harbour-s104', 'harbour-s111']);
    assert.deepStrictEqual(
      ['harbour-s104', 'harbour-s111'].map((id) => [
        charts[id].type,
        charts[id].bounds,
        charts[id].v2.url,
        charts[id]._datasets?.datasets.map((d) => d.file)
      ]),
      [
        ['S-104', [0, 0, 0.5, 0.5], '~tilePath~/harbour-s104/datasets', [`${level}.h5`]],
        ['S-111', [0.5, 0.5, 1, 1], '~tilePath~/harbour-s111/datasets', [`${current}.h5`]]
      ],
      'a file named for another product is left out'
    );
    assert.deepStrictEqual(charts['harbour-s104'].time, {
      current: true,
      forecast: true,
      from: '2025-11-17T06:15:00.000Z',
      to: '2025-11-19T06:00:00.000Z'
    });
    assert.deepStrictEqual(charts['harbour-s104']._datasets?.datasets[0]?.temporalExtent, {
      begin: '2025-11-17T06:15:00.000Z',
      end: '2025-11-19T06:00:00.000Z'
    });
    assert.strictEqual(charts['harbour-s111'].time, undefined, 'no timeline without extents');
  });

  it('takes a forecast timeline’s step from the instants its datasets hold', async () => {
    const base = path.join(tmp, 'charts-forecast-step');
    const name = '111TCSK_1_ABCDEF';
    writeSet(path.join(base, 'currents'), [
      {
        file: `file:/S-111/${name}.h5`,
        product: 'S-111',
        bounds: [166, -23, 167, -22],
        temporal: ['2026-12-14T00:00:00Z', '2026-12-14T03:00:00Z']
      }
    ]);
    const times = ['00', '01', '02', '03'].map((h) => `2026-12-14T${h}:00:00Z`);
    const nodes = 4;
    const bytes = await writeS111({
      grid: { origin: [166, -23], spacing: [1, 1], columns: 2, rows: 2 },
      times,
      dataDynamicity: DataDynamicity.HydrodynamicForecast,
      issued: times[0],
      depth: { kind: 'layerAverage', thickness: 10 },
      speeds: times.map(() => new Float32Array(nodes).fill(1)),
      directions: times.map(() => new Float32Array(nodes).fill(90))
    });
    fs.writeFileSync(path.join(base, 'currents', 'S100_ROOT', 'S-111', `${name}.h5`), bytes);
    const charts = await findCharts(base);
    assert.deepStrictEqual(charts['currents-s111'].time, {
      current: true,
      forecast: true,
      from: '2026-12-14T00:00:00.000Z',
      to: '2026-12-14T03:00:00.000Z',
      step: 3600000
    });
  });

  it('gives a single forecast instant as its only value, and the catalog’s extents when a file cannot be read', async () => {
    const write = async (file: string, times: string[]): Promise<void> => {
      const bytes = await writeS111({
        grid: { origin: [166, -23], spacing: [1, 1], columns: 2, rows: 2 },
        times,
        dataDynamicity: DataDynamicity.HydrodynamicForecast,
        issued: times[0],
        depth: { kind: 'layerAverage', thickness: 10 },
        speeds: times.map(() => new Float32Array(4).fill(1)),
        directions: times.map(() => new Float32Array(4).fill(90))
      });
      fs.writeFileSync(file, bytes);
    };
    const one = path.join(tmp, 'charts-forecast-one');
    writeSet(path.join(one, 'currents'), [
      {
        file: 'file:/S-111/111TCSK_1_ONE.h5',
        product: 'S-111',
        bounds: [166, -23, 167, -22],
        temporal: ['2026-12-14T00:00:00Z', '2026-12-14T00:00:00Z']
      }
    ]);
    await write(path.join(one, 'currents', 'S100_ROOT', 'S-111', '111TCSK_1_ONE.h5'), [
      '2026-12-14T00:00:00Z'
    ]);
    assert.deepStrictEqual((await findCharts(one))['currents-s111'].time, {
      current: true,
      forecast: true,
      from: '2026-12-14T00:00:00.000Z',
      to: '2026-12-14T00:00:00.000Z',
      values: ['2026-12-14T00:00:00.000Z']
    });

    const broken = path.join(tmp, 'charts-forecast-broken');
    writeSet(path.join(broken, 'currents'), [
      {
        file: 'file:/S-111/111TCSK_1_GOOD.h5',
        product: 'S-111',
        bounds: [166, -23, 167, -22],
        temporal: ['2026-12-14T00:00:00Z', '2026-12-14T01:00:00Z']
      },
      {
        file: 'file:/S-111/111TCSK_2_BAD.h5',
        product: 'S-111',
        bounds: [166, -23, 167, -22],
        temporal: ['2026-12-14T02:00:00Z', '2026-12-14T05:00:00Z']
      }
    ]);
    const folder = path.join(broken, 'currents', 'S100_ROOT', 'S-111');
    await write(path.join(folder, '111TCSK_1_GOOD.h5'), [
      '2026-12-14T00:00:00Z',
      '2026-12-14T01:00:00Z'
    ]);
    fs.writeFileSync(path.join(folder, '111TCSK_2_BAD.h5'), 'not HDF5');
    assert.deepStrictEqual((await findCharts(broken))['currents-s111'].time, {
      current: true,
      forecast: true,
      from: '2026-12-14T00:00:00.000Z',
      to: '2026-12-14T05:00:00.000Z'
    });
  });

  it('serves an S-102-only set as one chart and lists it in My Charts', async () => {
    const base = path.join(tmp, 'charts-s102');
    writeSet(path.join(base, 'bathymetry'), [
      { file: surfaceFile(S, 1), product: 'S-102', bounds: [-72, 46, -71, 47] }
    ]);
    const charts = await findCharts(base);
    assert.deepStrictEqual(Object.keys(charts), ['bathymetry-s102']);
    const chart = charts['bathymetry-s102'];
    assert.strictEqual(chart._fileFormat, 'hdf5');
    assert.strictEqual(chart.type, 'S-102');
    assert.strictEqual(chart.format, 'hdf5');
    assert.deepStrictEqual(chart.bounds, [-72, 46, -71, 47]);
    assert.strictEqual(chart.v2.url, '~tilePath~/bathymetry-s102/datasets');
    const scanned = await scanChartsRecursively(base);
    assert.deepStrictEqual(
      scanned.map((c) => [c.name, c.type]),
      [['bathymetry', 'S-102']]
    );
  });

  it('serves a set’s S-122 marine protected areas as a GML chart of their own', async () => {
    const base = path.join(tmp, 'charts-s122');
    writeSet(path.join(base, 'lagoon'), [
      { file: cellFile(A, 1, '000'), bounds: [166, -23, 167, -22] },
      { file: 'file:/S-122/122ODCXZ9-492-288.gml', product: 'S-122', bounds: [166, -23, 167, -22] },
      { file: 'file:/S-122/122ODCXZ9-492-289.h5', product: 'S-122', bounds: [166, -24, 167, -23] }
    ]);
    const charts = await findCharts(base);
    assert.deepStrictEqual(Object.keys(charts).sort(), ['lagoon', 'lagoon-s122']);
    const chart = charts['lagoon-s122'];
    assert.deepStrictEqual(
      [chart._fileFormat, chart.format, chart.type, chart.v2.url],
      ['gml', 'gml', 'S-122', '~tilePath~/lagoon-s122/datasets']
    );
    assert.deepStrictEqual(
      chart._datasets?.datasets.map((d) => d.file),
      ['122ODCXZ9-492-288.gml'],
      'a file that is not GML is left out'
    );
  });

  it('still reads the charts inside a folder of S-102 surfaces alone', async () => {
    const base = path.join(tmp, 'charts-s102-nested');
    const dir = path.join(base, 'bathymetry');
    writeSet(dir, [{ file: surfaceFile(S, 1), product: 'S-102', bounds: [-72, 46, -71, 47] }]);
    fs.copyFileSync(FIXTURE, path.join(dir, 'harbour.mbtiles'));
    fs.mkdirSync(path.join(dir, 'extras'));
    const charts = await findCharts(base);
    try {
      assert.deepStrictEqual(Object.keys(charts).sort(), ['bathymetry-s102', 'harbour']);
    } finally {
      for (const chart of Object.values(charts)) {
        closeChartHandle(chart);
      }
    }
    const scanned = await scanChartsRecursively(base);
    assert.deepStrictEqual(scanned.map((c) => c.name).sort(), ['bathymetry', 'harbour.mbtiles']);
    assert.deepStrictEqual((await scanAllFolders(base)).sort(), [
      'bathymetry',
      path.join('bathymetry', 'extras')
    ]);
  });

  it('reads nothing inside a tile folder, as the loader does, even with S-102 surfaces', async () => {
    const base = path.join(tmp, 'charts-s102-tiles');
    const dir = path.join(base, 'tiles');
    writeSet(dir, [{ file: surfaceFile(S, 1), product: 'S-102', bounds: [-72, 46, -71, 47] }]);
    fs.writeFileSync(
      path.join(dir, 'tilemapresource.xml'),
      '<TileMap><Title>Tiles</Title><TileFormat extension="png"/></TileMap>'
    );
    fs.copyFileSync(FIXTURE, path.join(dir, 'harbour.mbtiles'));
    assert.deepStrictEqual(Object.keys(await findCharts(base)), ['tiles']);
    const scanned = await scanChartsRecursively(base);
    assert.ok(!scanned.some((c) => c.name === 'harbour.mbtiles'));
    assert.deepStrictEqual(await scanAllFolders(base), []);
  });

  it('reads a set behind a tilemapresource.xml naming no format, as the loader does', async () => {
    const base = path.join(tmp, 'charts-s102-bad-tiles');
    const dir = path.join(base, 'bathymetry');
    writeSet(dir, [{ file: surfaceFile(S, 1), product: 'S-102', bounds: [-72, 46, -71, 47] }]);
    fs.writeFileSync(path.join(dir, 'tilemapresource.xml'), '<TileMap/>');
    fs.copyFileSync(FIXTURE, path.join(dir, 'harbour.mbtiles'));
    const charts = await findCharts(base);
    try {
      assert.deepStrictEqual(Object.keys(charts).sort(), ['bathymetry-s102', 'harbour']);
    } finally {
      for (const chart of Object.values(charts)) {
        closeChartHandle(chart);
      }
    }
    const scanned = await scanChartsRecursively(base);
    assert.deepStrictEqual(scanned.map((c) => c.name).sort(), ['bathymetry', 'harbour.mbtiles']);
    assert.deepStrictEqual(await scanAllFolders(base), ['bathymetry']);
  });

  it("gives a set's S-102 chart an identifier no chart named by its file or folder has", async () => {
    const base = path.join(tmp, 'charts-s102-names');
    const surfaces: Entry[] = [
      { file: surfaceFile(S, 1), product: 'S-102', bounds: [-72, 46, -71, 47] }
    ];
    writeSet(path.join(base, 'quebec'), [
      { file: cellFile(A, 1, '000'), bounds: [-72, 46, -71, 47] },
      ...surfaces
    ]);
    // Read before the set's folder, and beside it.
    fs.mkdirSync(path.join(base, 'a'));
    fs.copyFileSync(FIXTURE, path.join(base, 'a', 'quebec-s102.mbtiles'));
    writeSet(path.join(base, 'quebec-s102-2'), [
      { file: cellFile(B, 1, '000'), bounds: [-72, 46, -71, 47] }
    ]);
    const charts = await findCharts(base);
    assert.deepStrictEqual(Object.keys(charts).sort(), [
      'quebec',
      'quebec-s102',
      'quebec-s102-2',
      'quebec-s102-3'
    ]);
    assert.strictEqual(charts['quebec-s102']._fileFormat, 'mbtiles');
    assert.strictEqual(charts['quebec-s102-2']._fileFormat, 's101');
    const surfacesChart = charts['quebec-s102-3'];
    assert.strictEqual(surfacesChart._fileFormat, 'hdf5');
    assert.strictEqual(surfacesChart.v2.url, '~tilePath~/quebec-s102-3/datasets');
    for (const chart of Object.values(charts)) {
      closeChartHandle(chart);
    }
  });

  it('lists an exchange set whose metadata.json cannot be read', async () => {
    const base = path.join(tmp, 'charts-bad-metadata');
    const dir = path.join(base, 'harbour');
    writeSet(dir, [{ file: cellFile(A, 1, '000'), bounds: [0, 0, 1, 1] }]);
    fs.writeFileSync(path.join(dir, 'metadata.json'), '{ not json');
    const scanned = await scanChartsRecursively(base);
    assert.deepStrictEqual(
      scanned.map((c) => [c.name, c.type]),
      [['harbour', 'S-101']]
    );
    assert.strictEqual((await findCharts(base)).harbour?._fileFormat, 's101');
  });

  it('is served as an S-101 chart and listed in My Charts', async () => {
    const base = path.join(tmp, 'charts');
    writeSet(path.join(base, 'quebec'), [
      { file: cellFile(A, 1, '000'), bounds: [-72, 46, -71, 47], optimum: 22000 }
    ]);
    writeSet(path.join(base, 'Quebec#1'), [
      { file: cellFile(A, 1, '000'), bounds: [-72, 46, -71, 47], optimum: 22000 }
    ]);
    const charts = await findCharts(base);
    const chart = charts.quebec;
    assert.ok(chart);
    assert.strictEqual(chart._fileFormat, 's101');
    assert.strictEqual(chart.type, 'S-101');
    assert.strictEqual(chart.scale, 22000);
    assert.deepStrictEqual(chart.bounds, [-72, 46, -71, 47]);
    assert.strictEqual(chart.v2.url, '~tilePath~/quebec/cells');
    assert.strictEqual(charts['Quebec#1']?.v2.url, '~tilePath~/Quebec%231/cells');

    const scanned = await scanChartsRecursively(base);
    assert.deepStrictEqual(scanned.map((c) => [c.name, c.type, c.isDirectory]).sort(), [
      ['Quebec#1', 'S-101', true],
      ['quebec', 'S-101', true]
    ]);
  });
});
