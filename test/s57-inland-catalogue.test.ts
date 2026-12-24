import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import {
  ATTRIBUTES_HEADER,
  OBJECT_CLASSES_HEADER,
  mergeInlandCatalogue,
  parseCsvLine,
  parseFeatureCatalogue
} from '../dist/catalog/s57-inland-catalogue.js';
import { S57_CATALOGUE_DIR, S57_CATALOGUE_FILES } from '../dist/utils/s57-catalogue.js';

const GDAL_CLASSES = [
  OBJECT_CLASSES_HEADER,
  '17,"Buoy, lateral",BOYLAT,BOYSHP;CATLAM;COLOUR;,INFORM;SCAMIN;,SORDAT;SORIND;,G,Point;',
  '17000,Anchor berth,achbrt,catach;,INFORM;,SORDAT;,G,Point;Area;',
  '17020,Old class,oldcls,,,,G,Area;'
].join('\n');

const GDAL_ATTRIBUTES = [
  ATTRIBUTES_HEADER,
  '4,Boyshape,BOYSHP,E,F',
  '13,Category of lateral mark,CATLAM,E,F',
  '75,Colour,COLOUR,L,F',
  '102,Information,INFORM,S,F',
  '116,Object name,OBJNAM,S,F',
  '133,Scale minimum,SCAMIN,I,F',
  '147,Source date,SORDAT,A,F',
  '148,Source indication,SORIND,A,F',
  '17000,Category of Anchorage area,catach,L,F'
].join('\n');

// Shaped like the published catalogue, including its stray closing tag.
const CATALOGUE = `<?xml version="1.0"?>
<Catalogue xmlns="http://ienc.openecdis.org">
<Header edition="2.6.0" title="IENC Feature Catalogue"/>
<Attributes>
<Attribute useType="F" valueType="E" acronym="BOYSHP" code="4">
<DataDictionaryReference token="HYDRO" code="4"><Name>Buoy shape</Name></DataDictionaryReference>
<Enumeration value="1"><DataDictionaryReference><Name>conical</Name></DataDictionaryReference></Enumeration>
</Enumeration>
</Attribute>
<Attribute useType="F" valueType="E" acronym="catlam" code="17011">
<DataDictionaryReference token="IENC" code="17011"><Name>Category of lateral mark</Name></DataDictionaryReference>
</Attribute>
<Attribute useType="F,S" valueType="T" acronym="typatn" code="18047">
<DataDictionaryReference token="IENC" code="18047"><Name>Type of aid, &amp; more</Name></DataDictionaryReference>
</Attribute>
</Attributes>
<Features>
<Feature primitive="P" acronym="BOYLAT" type="G" code="17">
<DataDictionaryReference token="HYDRO" code="17"><Name>Buoy, lateral</Name></DataDictionaryReference>
<AttributeBinding acronym="BOYSHP" usage="M"/>
<AttributeBinding acronym="catlam" usage="M"/>
<AttributeBinding acronym="typatn" usage="O"/>
</Feature>
<Feature primitive="P" acronym="boylat" type="G" code="17029">
<DataDictionaryReference token="IENC" code="17029"><Name>Buoy, lateral</Name></DataDictionaryReference>
<AttributeBinding acronym="BOYSHP" usage="M"/>
<AttributeBinding acronym="catlam" usage="M"/>
<AttributeBinding acronym="COLOUR" usage="M"/>
<AttributeBinding acronym="OBJNAM" usage="C"/>
<AttributeBinding acronym="SCAMIN" usage="M"/>
<AttributeBinding acronym="SORDAT" usage="C"/>
<AttributeBinding acronym="nosuch" usage="O"/>
</Feature>
<Feature primitive="P,A" acronym="newcls" type="G" code="17020">
<DataDictionaryReference token="IENC" code="17020"><Name>New class</Name></DataDictionaryReference>
</Feature>
<Feature primitive="N" acronym="tisdge" type="O" code="17068">
<DataDictionaryReference token="IENC" code="17068"><Name>Time schedule, general</Name></DataDictionaryReference>
</Feature>
</Features>
</Catalogue>`;

const rowOf = (csv: string, code: string): string[] | undefined =>
  csv
    .split('\n')
    .map(parseCsvLine)
    .find((fields) => fields[0] === code);

describe('S-57 inland catalogue', () => {
  const catalogue = parseFeatureCatalogue(CATALOGUE);
  const merged = mergeInlandCatalogue(GDAL_CLASSES, GDAL_ATTRIBUTES, catalogue);

  it('reads the catalogue despite its stray closing tag', () => {
    assert.strictEqual(catalogue.edition, '2.6.0');
    assert.deepStrictEqual(
      catalogue.attributes.map((a) => a.acronym),
      ['BOYSHP', 'catlam', 'typatn']
    );
    assert.strictEqual(catalogue.attributes[2].name, 'Type of aid, & more');
    assert.deepStrictEqual(catalogue.features[1].primitives, ['P']);
  });

  it('adds the classes GDAL lacks, with their attributes', () => {
    assert.deepStrictEqual(rowOf(merged.objectClasses, '17029'), [
      '17029',
      'Buoy, lateral',
      'boylat',
      'BOYSHP;catlam;COLOUR;OBJNAM;',
      'SCAMIN;',
      'SORDAT;',
      'G',
      'Point;'
    ]);
    assert.deepStrictEqual(rowOf(merged.objectClasses, '17068')?.slice(2), [
      'tisdge',
      '',
      '',
      '',
      'C',
      ''
    ]);
    assert.ok(merged.skipped.includes('boylat: attribute nosuch is not defined'));
  });

  it('adds the attributes GDAL lacks, free text as strings', () => {
    assert.deepStrictEqual(merged.addedAttributes, ['catlam', 'typatn']);
    assert.deepStrictEqual(rowOf(merged.attributes, '18047'), [
      '18047',
      'Type of aid, & more',
      'typatn',
      'S',
      'F'
    ]);
  });

  it('extends GDAL classes without repeating an attribute in another case', () => {
    assert.deepStrictEqual(rowOf(merged.objectClasses, '17')?.[3], 'BOYSHP;CATLAM;COLOUR;typatn;');
    assert.deepStrictEqual(merged.extendedClasses, ['BOYLAT: typatn']);
  });

  it('keeps GDAL’s row where it defines a code otherwise', () => {
    assert.strictEqual(rowOf(merged.objectClasses, '17020')?.[2], 'oldcls');
    assert.ok(merged.skipped.some((s) => s.startsWith('class newcls (17020)')));
    assert.strictEqual(merged.objectClasses.split('\n')[0], OBJECT_CLASSES_HEADER);
    assert.strictEqual(merged.attributes.split('\n')[0], ATTRIBUTES_HEADER);
  });
});

describe('the shipped S-57 catalogue', () => {
  const read = (file: string): string =>
    fs.readFileSync(path.join(S57_CATALOGUE_DIR, file), 'utf8');
  const classes = read('s57objectclasses.csv').trim().split('\n').slice(1).map(parseCsvLine);
  const attributes = read('s57attributes.csv').trim().split('\n').slice(1).map(parseCsvLine);
  const known = new Set(attributes.map((a) => a[2]));

  it('has every file GDAL reads', () => {
    for (const file of S57_CATALOGUE_FILES) {
      assert.ok(fs.statSync(path.join(S57_CATALOGUE_DIR, file)).size > 0, file);
    }
  });

  it('has the inland lateral buoys and beacons', () => {
    const boylat = classes.find((c) => c[0] === '17029');
    const bcnlat = classes.find((c) => c[0] === '17028');
    assert.strictEqual(boylat?.[2], 'boylat');
    assert.strictEqual(bcnlat?.[2], 'bcnlat');
    for (const acronym of ['BOYSHP', 'catlam', 'COLOUR', 'COLPAT', 'OBJNAM']) {
      assert.ok(boylat?.[3].split(';').includes(acronym), acronym);
    }
  });

  // GDAL's Additional Military Layers (20000 and up) carry slips of their own.
  it('lists each class attribute once, and only defined ones', () => {
    for (const c of classes.filter((row) => Number(row[0]) < 20000)) {
      const listed = c.slice(3, 6).join(';').split(';').filter(Boolean);
      const lower = listed.map((a) => a.toLowerCase());
      assert.strictEqual(new Set(lower).size, lower.length, `${c[2]} repeats an attribute`);
      for (const acronym of listed) {
        assert.ok(known.has(acronym), `${c[2]}: ${acronym} is not defined`);
      }
    }
  });
});
