/**
 * The S-101 portrayal catalogue a server fetches once and keeps in its data
 * dir, packed by the s-100 library; on made-up catalogue files.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

import {
  bundleS101Catalogue,
  IHO_S101_NOTICE,
  S100Catalogue
} from '../dist/utils/s100-catalogue.js';

const SOURCE = 'https://example.org/ProgramData/';

const PC = 'S-101_Portrayal-Catalogue/05063500e898544c90078ab78a61efc72b7e62f3/PortrayalCatalog/';
const FC =
  'S-101-Documentation-and-FC/d0dcb87064bd3fefaaa13f93eb994bb5c93e8a8c/S-101FC/version%202.1.0/101_Feature_Catalogue_2.1.0.20260612_Unsigned.xml';

const FILES: Partial<Record<string, string>> = {
  [`${PC}portrayal_catalogue.xml`]: `<portrayalCatalogue>
    <rules><ruleFile><fileName>main.lua</fileName><fileType>Rule</fileType></ruleFile></rules>
    <symbols><symbol><fileName>BOYCAN01.svg</fileName><fileType>Symbol</fileType></symbol></symbols>
  </portrayalCatalogue>`,
  [`${PC}Rules/main.lua`]: 'return 1',
  [`${PC}Symbols/BOYCAN01.svg`]: '<svg/>',
  [FC]: '<S100_FC_FeatureCatalogue/>'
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
    const catalogue = new S100Catalogue({
      product: 'S-101',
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

  it('packs again a catalogue an earlier library release packed, serving it meanwhile', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 's101-catalogue-'));
    const asked: string[] = [];
    const catalogue = new S100Catalogue({
      product: 'S-101',
      dataDir,
      userAgent: 'test',
      source: SOURCE,
      fetchText: fetchFrom(FILES, asked)
    });
    await catalogue.ensure();
    assert.strictEqual(catalogue.current(), true);
    const packedBy = path.join(path.dirname(catalogue.file), 'packed-by');
    fs.writeFileSync(packedBy, '0.1.0');
    assert.strictEqual(catalogue.ready(), true, 'still served');
    assert.strictEqual(catalogue.current(), false);

    await catalogue.ensure();
    assert.strictEqual(asked.length, 8, 'downloaded again');
    assert.strictEqual(catalogue.current(), true);
    assert.notStrictEqual(fs.readFileSync(packedBy, 'utf8'), '0.1.0');
  });

  it('does not download again when it cannot record who packed it, and records it later', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 's101-catalogue-'));
    const asked: string[] = [];
    const catalogue = new S100Catalogue({
      product: 'S-101',
      dataDir,
      userAgent: 'test',
      source: SOURCE,
      fetchText: fetchFrom(FILES, asked)
    });
    const packedBy = path.join(dataDir, 's101-catalogue', 'packed-by');
    fs.mkdirSync(packedBy, { recursive: true });

    await catalogue.ensure();
    assert.strictEqual(catalogue.error(), null);
    assert.strictEqual(catalogue.ready(), true, 'served');
    assert.strictEqual(catalogue.current(), false, 'not recorded');
    assert.strictEqual(catalogue.unrecorded(), true);
    await catalogue.ensure();
    assert.strictEqual(asked.length, 4, 'not downloaded again');

    fs.rmSync(packedBy, { recursive: true });
    await catalogue.ensure();
    assert.ok(fs.readFileSync(packedBy, 'utf8').length > 0, 'recorded once it can be');
    assert.strictEqual(catalogue.current(), true);
    assert.strictEqual(catalogue.unrecorded(), false);
    assert.strictEqual(asked.length, 4);
  });

  it('records an unrecorded catalogue once when several ask at the same time', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 's101-catalogue-'));
    const asked: string[] = [];
    const catalogue = new S100Catalogue({
      product: 'S-101',
      dataDir,
      userAgent: 'test',
      source: SOURCE,
      fetchText: fetchFrom(FILES, asked)
    });
    const packedBy = path.join(dataDir, 's101-catalogue', 'packed-by');
    fs.mkdirSync(packedBy, { recursive: true });
    await catalogue.ensure();
    fs.rmSync(packedBy, { recursive: true });

    const asks = [catalogue.ensure(), catalogue.ensure(), catalogue.ensure()];
    assert.strictEqual(catalogue.downloading(), true, 'recording counts as under way');
    assert.strictEqual(asks[1], asks[0]);
    assert.strictEqual(asks[2], asks[0]);
    await Promise.all(asks);
    assert.strictEqual(catalogue.current(), true);
    assert.strictEqual(catalogue.downloading(), false);
    assert.strictEqual(asked.length, 4, 'not downloaded again');
  });

  it('packs again a catalogue that does not say who packed it', () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 's101-catalogue-'));
    const catalogue = new S100Catalogue({
      product: 'S-101',
      dataDir,
      userAgent: 'test',
      source: SOURCE,
      fetchText: fetchFrom(FILES, [])
    });
    fs.mkdirSync(path.dirname(catalogue.file), { recursive: true });
    fs.writeFileSync(catalogue.file, '{}');
    assert.strictEqual(catalogue.ready(), true);
    assert.strictEqual(catalogue.current(), false);
  });

  it("fetches another product's catalogue from its own folders", async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 's100-catalogue-'));
    const asked: string[] = [];
    const catalogue = new S100Catalogue({
      product: 'S-111',
      dataDir,
      userAgent: 'test',
      source: SOURCE,
      fetchText: fetchFrom(
        {
          'PC/S111_Portrayal/portrayal_catalogue.xml': `<portrayalCatalog>
            <rules><ruleFile><fileName>main.xsl</fileName><fileType>Rule</fileType></ruleFile></rules>
          </portrayalCatalog>`,
          'PC/S111_Portrayal/Rules/main.xsl': '<xsl:transform/>',
          'FC/S-111_FC.xml': '<S100_FC_FeatureCatalogue/>'
        },
        asked
      )
    });
    await catalogue.ensure();
    assert.strictEqual(catalogue.file, path.join(dataDir, 's111-catalogue', 'catalogue.json'));
    const packed = JSON.parse(fs.readFileSync(catalogue.file, 'utf8')) as {
      rules: Record<string, string>;
    };
    assert.deepStrictEqual(packed.rules, { 'main.xsl': '<xsl:transform/>' });
    assert.strictEqual(asked.length, 3);
  });

  it('fetches the S-122 2.0 catalogue from its edition folder, and packs again what came from elsewhere', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 's100-catalogue-'));
    const asked: string[] = [];
    const s122 = (source: string) =>
      new S100Catalogue({
        product: 'S-122',
        dataDir,
        userAgent: 'test',
        source,
        fetchText: fetchFrom(
          {
            'PC/2.0.0/portrayal_catalogue.xml': `<portrayalCatalogue>
              <rules><ruleFile><fileName>main.lua</fileName><fileType>Rule</fileType></ruleFile></rules>
            </portrayalCatalogue>`,
            'PC/2.0.0/Rules/main.lua': 'return 2',
            'FC/122_FC_2.0.0.20260901.xml': '<S100_FC_FeatureCatalogue/>'
          },
          asked
        )
      });
    const catalogue = s122(SOURCE);
    await catalogue.ensure();
    assert.strictEqual(catalogue.file, path.join(dataDir, 's122-catalogue', 'catalogue.json'));
    assert.strictEqual(asked.length, 3);
    assert.strictEqual(catalogue.current(), true);
    assert.strictEqual(
      s122('https://example.org/other/').current(),
      false,
      'another location packs again'
    );
  });

  it('keeps nothing and says why when a file is missing', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 's101-catalogue-'));
    const catalogue = new S100Catalogue({
      product: 'S-101',
      dataDir,
      userAgent: 'test',
      source: SOURCE,
      fetchText: fetchFrom({ ...FILES, [`${PC}Rules/main.lua`]: undefined }, [])
    });
    await assert.rejects(catalogue.ensure());
    assert.strictEqual(catalogue.ready(), false);
    assert.match(catalogue.error() ?? '', /main\.lua: HTTP 404/);
    assert.strictEqual(catalogue.downloading(), false);
  });
  it('packs the shipped catalogue without a download', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 's101-catalogue-'));
    const bundled = path.join(dataDir, 'bundle');
    const asked: string[] = [];
    await bundleS101Catalogue({ dir: bundled, source: SOURCE, fetchText: fetchFrom(FILES, asked) });
    assert.strictEqual(asked.length, 4);
    assert.match(fs.readFileSync(path.join(bundled, 'NOTICE'), 'utf8'), /Permission No 17\/2026/);
    assert.ok(fs.readFileSync(path.join(bundled, 'NOTICE'), 'utf8').startsWith(IHO_S101_NOTICE));
    await bundleS101Catalogue({ dir: bundled, source: SOURCE, fetchText: fetchFrom(FILES, asked) });
    assert.strictEqual(asked.length, 4, 'a bundle of this edition is kept');

    const offline = (source: string) =>
      new S100Catalogue({
        product: 'S-101',
        dataDir,
        userAgent: 'test',
        source,
        bundled,
        fetchText: () => Promise.reject(new Error('offline'))
      });
    const catalogue = offline(SOURCE);
    assert.strictEqual(catalogue.bundled(), true);
    await catalogue.ensure();
    const packed = JSON.parse(fs.readFileSync(catalogue.file, 'utf8')) as {
      rules: Record<string, string>;
    };
    assert.deepStrictEqual(packed.rules, { 'main.lua': 'return 1' });
    assert.strictEqual(catalogue.current(), true);
    assert.strictEqual(
      offline('https://example.org/other/').bundled(),
      false,
      'a bundle of another edition is not used'
    );
  });
});
