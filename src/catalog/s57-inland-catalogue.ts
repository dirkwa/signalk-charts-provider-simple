/**
 * GDAL's S-57 object class and attribute lists, completed with the classes
 * and attributes of the IEHG Inland ENC Feature Catalogue. GDAL reads a cell
 * against these lists: a feature whose class code they lack goes to its
 * catch-all `Generic` layer without its attributes, and an attribute a class
 * does not list is dropped. Inland ENCs encode most of their buoys and
 * beacons in classes GDAL's own lists lack (`boylat` 17029, `bcnlat` 17028).
 *
 * Pure: the CLI (s57-catalogue-cli.ts) fetches the inputs and writes the
 * result into `assets/s57-catalogue/`, which `S57_CSV` points GDAL at.
 */

export const OBJECT_CLASSES_HEADER =
  '"Code","ObjectClass","Acronym","Attribute_A","Attribute_B","Attribute_C","Class","Primitives"';
export const ATTRIBUTES_HEADER = '"Code","Attribute","Acronym","Attributetype","Class"';

// GDAL's lists keep these attributes apart from a class's own: Attribute_B
// holds the informational ones, Attribute_C the record and source ones.
const ATTRIBUTE_SET_B = new Set([
  'INFORM',
  'NINFOM',
  'NTXTDS',
  'PICREP',
  'SCAMAX',
  'SCAMIN',
  'TXTDSC',
  'updmsg'
]);
const ATTRIBUTE_SET_C = new Set(['RECDAT', 'RECIND', 'SORDAT', 'SORIND']);

const PRIMITIVES: Record<string, string> = { P: 'Point', L: 'Line', A: 'Area' };
// The catalogue's `O` (collection) is GDAL's `C`.
const CLASS_TYPES: Record<string, string> = { G: 'G', M: 'M', O: 'C' };
// The catalogue's free text `T` is GDAL's string `S`.
const VALUE_TYPES: Record<string, string> = {
  E: 'E',
  L: 'L',
  F: 'F',
  I: 'I',
  A: 'A',
  S: 'S',
  T: 'S'
};

export interface CatalogueAttribute {
  code: number;
  acronym: string;
  name: string;
  valueType: string;
  useType: string;
}

export interface CatalogueFeature {
  code: number;
  acronym: string;
  name: string;
  type: string;
  primitives: string[];
  /** Acronyms of the attributes bound to the feature, in catalogue order. */
  attributes: string[];
}

export interface FeatureCatalogue {
  edition: string;
  attributes: CatalogueAttribute[];
  features: CatalogueFeature[];
}

export interface InlandCatalogueResult {
  objectClasses: string;
  attributes: string;
  addedClasses: string[];
  addedAttributes: string[];
  /** Classes GDAL has that gained attributes, as `ACRONYM: attr, attr`. */
  extendedClasses: string[];
  /** Catalogue entries left out, with the reason. */
  skipped: string[];
}

const attrValues = (tag: string): Record<string, string> =>
  Object.fromEntries([...tag.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));

const decodeXml = (s: string): string =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');

const firstName = (body: string): string => {
  const match = /<Name>([^<]*)<\/Name>/.exec(body);
  return match ? decodeXml(match[1]).replace(/\s+/g, ' ').trim() : '';
};

/**
 * Reads the catalogue's XML by its elements' tags rather than with an XML
 * parser: the published files are not well-formed (edition 2.6 corr2 and
 * corr3 close an `Enumeration` twice), and only the opening tags, the names
 * and the attribute bindings are needed.
 */
export function parseFeatureCatalogue(xml: string): FeatureCatalogue {
  const header = /<Header [^>]*>/.exec(xml);
  const edition = header ? (attrValues(header[0]).edition ?? '') : '';
  const attrStart = xml.indexOf('<Attributes>');
  const attrEnd = xml.indexOf('</Attributes>');
  if (attrStart < 0 || attrEnd < 0) {
    throw new Error('Feature catalogue: no <Attributes> section');
  }
  const attributeSection = xml.slice(attrStart, attrEnd);
  const attributes: CatalogueAttribute[] = [];
  for (const m of attributeSection.matchAll(/<Attribute ([^>]*)>([\s\S]*?)(?=<Attribute |$)/g)) {
    const a = attrValues(m[1]);
    attributes.push({
      code: Number(a.code),
      acronym: a.acronym ?? '',
      name: firstName(m[2]),
      valueType: a.valueType ?? '',
      useType: a.useType ?? ''
    });
  }
  const features: CatalogueFeature[] = [];
  for (const m of xml.matchAll(/<Feature ([^>]*)>([\s\S]*?)<\/Feature>/g)) {
    const a = attrValues(m[1]);
    features.push({
      code: Number(a.code),
      acronym: a.acronym ?? '',
      name: firstName(m[2]),
      type: a.type ?? '',
      primitives: (a.primitive ?? '')
        .split(',')
        .map((p) => p.trim())
        .filter((p) => p in PRIMITIVES),
      attributes: [...m[2].matchAll(/<AttributeBinding acronym="([^"]*)"/g)].map((b) => b[1])
    });
  }
  if (attributes.length === 0 || features.length === 0) {
    throw new Error('Feature catalogue: no attributes or features found');
  }
  return { edition, attributes, features };
}

/** One CSV line into its fields; quotes as GDAL's lists use them. */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      fields.push(field);
      field = '';
    } else {
      field += c;
    }
  }
  fields.push(field);
  return fields;
}

const csvField = (value: string): string =>
  /[",]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

const splitList = (s: string): string[] => s.split(';').filter((x) => x.length > 0);
const joinList = (items: readonly string[]): string => items.map((x) => `${x};`).join('');
const byAcronym = (a: string, b: string): number =>
  a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0;

interface Lines {
  header: string;
  rows: { code: number; fields: string[]; raw: string }[];
}

function readList(csv: string, header: string, what: string): Lines {
  const lines = csv.split(/\r?\n/);
  if (lines[0]?.trim() !== header) {
    throw new Error(`${what}: unexpected header ${JSON.stringify(lines[0])}`);
  }
  const rows: Lines['rows'] = [];
  for (const raw of lines.slice(1)) {
    if (raw.trim() === '') {
      continue;
    }
    const fields = parseCsvLine(raw);
    rows.push({ code: Number(fields[0]), fields, raw });
  }
  return { header, rows };
}

/**
 * GDAL's lists with every catalogue class and attribute they lack added, and
 * the catalogue's attribute bindings added to the classes GDAL has. GDAL's
 * own rows win where both define a code, and an attribute already listed for
 * a class under another case is not added again: OGR matches field names
 * without case, so a second one would take the first one's values.
 */
export function mergeInlandCatalogue(
  gdalObjectClasses: string,
  gdalAttributes: string,
  catalogue: FeatureCatalogue
): InlandCatalogueResult {
  const classes = readList(gdalObjectClasses, OBJECT_CLASSES_HEADER, 's57objectclasses.csv');
  const attributes = readList(gdalAttributes, ATTRIBUTES_HEADER, 's57attributes.csv');
  const skipped: string[] = [];

  const attrCodes = new Set(attributes.rows.map((r) => r.code));
  const known = new Map<string, string>();
  for (const row of attributes.rows) {
    known.set(row.fields[2], row.fields[4] ?? '');
  }
  const addedAttributes: string[] = [];
  const newAttrRows: string[] = [];
  for (const a of catalogue.attributes) {
    if (attrCodes.has(a.code) || known.has(a.acronym)) {
      continue;
    }
    const valueType = VALUE_TYPES[a.valueType];
    if (!Number.isInteger(a.code) || !a.acronym || !valueType) {
      skipped.push(`attribute ${a.acronym || String(a.code)}: unreadable definition`);
      continue;
    }
    const useType = a.useType.split(',')[0];
    attrCodes.add(a.code);
    known.set(a.acronym, useType);
    addedAttributes.push(a.acronym);
    newAttrRows.push(
      [String(a.code), a.name || a.acronym, a.acronym, valueType, useType].map(csvField).join(',')
    );
  }

  const usable = (acronyms: readonly string[], owner: string): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const acronym of acronyms) {
      if (!known.has(acronym)) {
        skipped.push(`${owner}: attribute ${acronym} is not defined`);
        continue;
      }
      if (!seen.has(acronym.toLowerCase())) {
        seen.add(acronym.toLowerCase());
        out.push(acronym);
      }
    }
    return out;
  };
  const group = (acronym: string): 0 | 1 | 2 =>
    ATTRIBUTE_SET_C.has(acronym) ? 2 : ATTRIBUTE_SET_B.has(acronym) ? 1 : 0;

  const byCode = new Map(catalogue.features.map((f) => [f.code, f]));
  const extendedClasses: string[] = [];
  const classLines = classes.rows.map((row) => {
    const feature = byCode.get(row.code);
    if (!feature || feature.acronym !== row.fields[2]) {
      return row.raw;
    }
    const sets = [
      splitList(row.fields[3] ?? ''),
      splitList(row.fields[4] ?? ''),
      splitList(row.fields[5] ?? '')
    ];
    const listed = new Set(sets.flat().map((x) => x.toLowerCase()));
    const extra = usable(feature.attributes, feature.acronym).filter(
      (x) => !listed.has(x.toLowerCase())
    );
    if (extra.length === 0) {
      return row.raw;
    }
    for (const acronym of extra) {
      sets[group(acronym)].push(acronym);
    }
    extendedClasses.push(`${feature.acronym}: ${extra.join(', ')}`);
    const fields = [...row.fields];
    fields[3] = joinList(sets[0].sort(byAcronym));
    fields[4] = joinList(sets[1].sort(byAcronym));
    fields[5] = joinList(sets[2].sort(byAcronym));
    return fields.map(csvField).join(',');
  });

  const classCodes = new Set(classes.rows.map((r) => r.code));
  const classAcronyms = new Set(classes.rows.map((r) => r.fields[2]));
  const addedClasses: string[] = [];
  for (const f of catalogue.features) {
    if (classCodes.has(f.code)) {
      if (classes.rows.find((r) => r.code === f.code)?.fields[2] !== f.acronym) {
        skipped.push(`class ${f.acronym} (${String(f.code)}): GDAL defines the code otherwise`);
      }
      continue;
    }
    const classType = CLASS_TYPES[f.type];
    if (!Number.isInteger(f.code) || !f.acronym || !classType || classAcronyms.has(f.acronym)) {
      skipped.push(`class ${f.acronym || String(f.code)}: unusable definition`);
      continue;
    }
    const sets: [string[], string[], string[]] = [[], [], []];
    for (const acronym of usable(f.attributes, f.acronym)) {
      sets[group(acronym)].push(acronym);
    }
    classCodes.add(f.code);
    classAcronyms.add(f.acronym);
    addedClasses.push(f.acronym);
    classLines.push(
      [
        String(f.code),
        f.name || f.acronym,
        f.acronym,
        joinList(sets[0].sort(byAcronym)),
        joinList(sets[1].sort(byAcronym)),
        joinList(sets[2].sort(byAcronym)),
        classType,
        joinList(f.primitives.map((p) => PRIMITIVES[p]))
      ]
        .map(csvField)
        .join(',')
    );
  }

  return {
    objectClasses: [classes.header, ...classLines].join('\n') + '\n',
    attributes:
      [attributes.header, ...attributes.rows.map((r) => r.raw), ...newAttrRows].join('\n') + '\n',
    addedClasses,
    addedAttributes,
    extendedClasses,
    skipped
  };
}
