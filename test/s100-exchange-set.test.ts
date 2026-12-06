import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readExchangeSet, setBounds } from '../dist/utils/s100-exchange-set.js';
import { findCharts } from '../dist/charts-loader.js';
import { scanChartsRecursively } from '../dist/utils/file-scanner.js';

interface Entry {
  file: string;
  edition?: number;
  update?: number;
  product?: string;
  bounds?: [number, number, number, number];
  optimum?: number;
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

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures');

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

  it('is no set without S-101 cells or without a catalog', async () => {
    const empty = path.join(tmp, 's102-only');
    writeSet(empty, [
      { file: 'file:/S-102/DATASET_FILES/102AA00X.h5', product: 'S-102', bounds: [0, 0, 1, 1] }
    ]);
    assert.strictEqual(await readExchangeSet(empty), null);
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

  it('lists the charts in a folder whose catalog has no S-101 cells', async () => {
    const base = path.join(tmp, 'charts-s102');
    const dir = path.join(base, 'bathymetry');
    writeSet(dir, [
      { file: 'file:/S-102/DATASET_FILES/102AA00X.h5', product: 'S-102', bounds: [0, 0, 1, 1] }
    ]);
    fs.copyFileSync(path.join(FIXTURES, 'test-chart.mbtiles'), path.join(dir, 'existing.mbtiles'));
    const scanned = await scanChartsRecursively(base);
    assert.deepStrictEqual(
      scanned.map((c) => c.name),
      ['existing.mbtiles']
    );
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
