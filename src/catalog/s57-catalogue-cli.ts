/**
 * Writes `assets/s57-catalogue/`: GDAL's S-57 lists with the IEHG Inland ENC
 * Feature Catalogue's classes and attributes added (s57-inland-catalogue.ts).
 * Run by hand (`npm run catalogue:s57`) when a source moves; the output is
 * committed. Not shipped itself.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeInlandCatalogue, parseFeatureCatalogue } from './s57-inland-catalogue.js';

const FETCH_TIMEOUT_MS = 60_000;
const USER_AGENT =
  'signalk-charts-provider-simple (+https://github.com/dirkwa/signalk-charts-provider-simple)';

const GDAL_TAG = 'v3.13.0';
const GDAL_DATA = `https://raw.githubusercontent.com/OSGeo/gdal/${GDAL_TAG}/ogr/ogrsf_frmts/s57/data`;
const GDAL_FILES: Record<string, string> = {
  's57objectclasses.csv': '06acd7c27d8b9cc0e02db9136aff60c9c95cfad2f5c0cbbd9cdf8aa4d07d8716',
  's57attributes.csv': 'f4b6dfe2e82fea5e7ee433e13683292a3fa09bb66750428e4b1578f99a46d2de',
  's57agencies.csv': '212ef7211ed83c4382ba59e2ee4437a7331713b29833bee7645c0731cabc4270',
  's57expectedinput.csv': 'd5b09a5c4248f3eb0906a4e3ac68d7380c86f819d70deae3662e736f0597bc6c'
};

// Inland ENC Feature Catalogue Ed 2.6 corr3 (2026-05-29), as published on
// https://editions.openecdis.org (IENC Product Specification 2.6).
const FEATURE_CATALOGUE = {
  url: 'https://2091047501-files.gitbook.io/~/files/v0/b/gitbook-x-prod.appspot.com/o/spaces%2F-LxvXHssgbEBz1FSiaVe-1073474949%2Fuploads%2FAENDrK1RzKMWu2MoL3g4%2FIENC_FC_26_corr_3.xml?alt=media&token=b64f5cdb-2e5d-4f01-93e0-ab013a3ef976',
  sha256: '03eb63b2e6c9f0b5aa515eb353d9934af6a2a0498556ad0e0b74641fbbce60b7',
  label: 'IEHG Inland ENC Feature Catalogue Ed 2.6 corr3'
};

async function fetchPinned(url: string, sha256: string): Promise<Buffer> {
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${String(response.status)}`);
  }
  const body = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(body).digest('hex');
  if (actual !== sha256) {
    throw new Error(`${url}: sha256 ${actual}, expected ${sha256}`);
  }
  return body;
}

const dir = fileURLToPath(new URL('../../assets/s57-catalogue', import.meta.url));
const gdal: Record<string, Buffer> = {};
for (const [name, sha256] of Object.entries(GDAL_FILES)) {
  gdal[name] = await fetchPinned(`${GDAL_DATA}/${name}`, sha256);
}
const catalogue = parseFeatureCatalogue(
  (await fetchPinned(FEATURE_CATALOGUE.url, FEATURE_CATALOGUE.sha256)).toString('utf8')
);
const merged = mergeInlandCatalogue(
  gdal['s57objectclasses.csv'].toString('utf8'),
  gdal['s57attributes.csv'].toString('utf8'),
  catalogue
);

fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 's57objectclasses.csv'), merged.objectClasses);
fs.writeFileSync(path.join(dir, 's57attributes.csv'), merged.attributes);
// Copied as published: the reader takes them byte for byte.
fs.writeFileSync(path.join(dir, 's57agencies.csv'), gdal['s57agencies.csv']);
fs.writeFileSync(path.join(dir, 's57expectedinput.csv'), gdal['s57expectedinput.csv']);
fs.writeFileSync(
  path.join(dir, 'SOURCES.md'),
  `# S-57 object classes and attributes

Written by \`npm run catalogue:s57\` (\`src/catalog/s57-catalogue-cli.ts\`); do
not edit by hand. GDAL's S-57 driver reads them through \`S57_CSV\`.

- GDAL ${GDAL_TAG}, \`ogr/ogrsf_frmts/s57/data/\` (MIT licence): all four files.
- ${FEATURE_CATALOGUE.label} (edition ${catalogue.edition}), Inland ENC
  Harmonization Group: the classes and attributes GDAL lacks, and the
  attributes the catalogue binds to classes GDAL has.

Classes added: ${merged.addedClasses.join(', ')}.

Attributes added: ${merged.addedAttributes.join(', ')}.
`
);

console.log(`S-57 catalogue in ${dir}`);
console.log(
  `${String(merged.addedClasses.length)} classes and ${String(merged.addedAttributes.length)} attributes added, ${String(merged.extendedClasses.length)} classes extended`
);
for (const line of merged.skipped) {
  console.log(`skipped: ${line}`);
}
