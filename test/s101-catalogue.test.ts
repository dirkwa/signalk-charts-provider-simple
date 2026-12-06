/**
 * The S-101 portrayal catalogue a server fetches once and keeps in its data
 * dir, packed by the s-100 library; on made-up catalogue files.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

import { S101Catalogue } from '../dist/utils/s101-catalogue.js';

const SOURCE = 'https://example.org/ProgramData/';

const FILES: Partial<Record<string, string>> = {
  'PC/S101_Portrayal/portrayal_catalogue.xml': `<portrayalCatalogue>
    <rules><ruleFile><fileName>main.lua</fileName><fileType>Rule</fileType></ruleFile></rules>
    <symbols><symbol><fileName>BOYCAN01.svg</fileName><fileType>Symbol</fileType></symbol></symbols>
  </portrayalCatalogue>`,
  'PC/S101_Portrayal/Rules/main.lua': 'return 1',
  'PC/S101_Portrayal/Symbols/BOYCAN01.svg': '<svg/>',
  'FC/S-101_FC.xml': '<S100_FC_FeatureCatalogue/>'
};

describe('S-101 portrayal catalogue', () => {
  let dataDir = '';

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const fetchFrom = (files: Partial<Record<string, string>>, asked: string[]) => (url: string) => {
    asked.push(url);
    const file = files[url.slice(SOURCE.length)];
    return file === undefined
      ? Promise.reject(new Error(`${url}: HTTP 404`))
      : Promise.resolve(file);
  };

  it('downloads and packs the catalogue once', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 's101-catalogue-'));
    const asked: string[] = [];
    const catalogue = new S101Catalogue({
      dataDir,
      userAgent: 'test',
      source: SOURCE,
      fetchText: fetchFrom(FILES, asked)
    });
    assert.strictEqual(catalogue.ready(), false);
    await Promise.all([catalogue.ensure(), catalogue.ensure()]);
    assert.strictEqual(catalogue.ready(), true);
    assert.strictEqual(asked.length, 4, 'each file once');

    const packed = JSON.parse(fs.readFileSync(catalogue.file, 'utf8')) as {
      rules: Record<string, string>;
      symbols: Record<string, string>;
      hostLua: string;
    };
    assert.deepStrictEqual(packed.rules, { 'main.lua': 'return 1' });
    assert.deepStrictEqual(packed.symbols, { BOYCAN01: '<svg/>' });
    assert.match(packed.hostLua, /Host/);
    assert.ok(fs.existsSync(path.join(dataDir, 's101-catalogue', 'CACHEDIR.TAG')));

    await catalogue.ensure();
    assert.strictEqual(asked.length, 4, 'not again once it is there');
  });

  it('keeps nothing and says why when a file is missing', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 's101-catalogue-'));
    const catalogue = new S101Catalogue({
      dataDir,
      userAgent: 'test',
      source: SOURCE,
      fetchText: fetchFrom({ ...FILES, 'PC/S101_Portrayal/Rules/main.lua': undefined }, [])
    });
    await assert.rejects(catalogue.ensure());
    assert.strictEqual(catalogue.ready(), false);
    assert.match(catalogue.error() ?? '', /main\.lua: HTTP 404/);
    assert.strictEqual(catalogue.downloading(), false);
  });
});
