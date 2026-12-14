import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildCatalogue } from '@dirkwa/s-100/catalogue';

const require = createRequire(import.meta.url);

/**
 * OpenS100 (the S-100 expert team's reference viewer) carries the IHO
 * portrayal and feature catalogues of S-102, S-104 and S-111. The plugin
 * does not ship them, so each server fetches the ones it needs once.
 */
export const S100_CATALOGUE_SOURCE =
  'https://raw.githubusercontent.com/S-100ExpertTeam/OpenS100/main/ProgramData/';

/**
 * S-101 Edition 2.1.0, the edition the IHO's permission to pass the
 * catalogues on names, from the IHO's own repositories at fixed commits:
 * OpenS100 still carries 2.0.0.
 */
export const S101_CATALOGUE_SOURCE = 'https://raw.githubusercontent.com/iho-ohi/';

/**
 * OpenS100 carries S-122 Edition 1.0 only; Edition 2.0, the one ECDIS take
 * up and Open Data Charts write, is in the IHO's own repository of the
 * product specification, read at a fixed commit.
 */
export const S122_CATALOGUE_SOURCE =
  'https://raw.githubusercontent.com/iho-ohi/S-122-Product-Specification-Development/d632aa0cad29a3eb99afd3bec8aeafeb187b4750/';

/** The products drawn with an IHO portrayal catalogue. */
export type CatalogueProduct = 'S-101' | 'S-102' | 'S-104' | 'S-111' | 'S-122';

interface CatalogueLocation {
  source: string;
  /** The portrayal catalogue's folder, relative to the source. */
  portrayal: string;
  /** The feature catalogue, relative to the source. */
  featureCatalogue: string;
}

function location(product: CatalogueProduct, source?: string): CatalogueLocation {
  if (product === 'S-101') {
    return {
      source: source ?? S101_CATALOGUE_SOURCE,
      portrayal:
        'S-101_Portrayal-Catalogue/05063500e898544c90078ab78a61efc72b7e62f3/PortrayalCatalog/',
      featureCatalogue:
        'S-101-Documentation-and-FC/d0dcb87064bd3fefaaa13f93eb994bb5c93e8a8c/S-101FC/version%202.1.0/101_Feature_Catalogue_2.1.0.20260612_Unsigned.xml'
    };
  }
  if (product === 'S-122') {
    return {
      source: source ?? S122_CATALOGUE_SOURCE,
      portrayal: 'PC/2.0.0/',
      featureCatalogue: 'FC/122_FC_2.0.0.20260901.xml'
    };
  }
  return {
    source: source ?? S100_CATALOGUE_SOURCE,
    portrayal: `PC/${compact(product)}_Portrayal/`,
    featureCatalogue: `FC/${product}_FC.xml`
  };
}

const CATALOGUE_FILE = 'catalogue.json';
// Which library release packed the catalogue, and from where: a new one may
// pack more (the feature catalogue's names, say) or a new host.lua, and a
// new location holds another edition, so either packs it again.
const PACKED_BY_FILE = 'packed-by';
const LIBRARY_VERSION = (require('@dirkwa/s-100/package.json') as { version: string }).version;
const FETCH_TIMEOUT_MS = 60_000;

/** `S-102` to `S102`, as OpenS100 and the cache folders name a product. */
const compact = (product: CatalogueProduct): string => product.replace('-', '');

// Marks the folder as a rebuildable cache, so backup tools can skip it.
const cachedirTag = (product: CatalogueProduct): string =>
  `Signature: 8a477f597d28d172789f06886806bc55\n# The ${product} portrayal catalogue; it is downloaded again when needed.\n`;

export type FetchText = (url: string) => Promise<string>;

const hostLua = (): Promise<string> =>
  fsp.readFile(require.resolve('@dirkwa/s-100/lua/host.lua'), 'utf8');

const portrayalUrl = (where: CatalogueLocation): string =>
  new URL(where.portrayal, where.source).href;

// A bundle's layout: the portrayal catalogue's files under PORTRAYAL_DIR as
// the catalogue lists them, the feature catalogue, the IHO's notice, and the
// location they came from, which says which edition the bundle holds.
const BUNDLED_PORTRAYAL = 'portrayal';
const BUNDLED_FC = 'feature-catalogue.xml';
const BUNDLED_FROM = 'source';
const BUNDLED_NOTICE = 'NOTICE';

function bundledPortrayalFile(dir: string, file: string): string {
  const root = path.resolve(dir, BUNDLED_PORTRAYAL);
  const resolved = path.resolve(root, file);
  if (!resolved.startsWith(root + path.sep)) {
    throw new Error(`${file}: outside the portrayal catalogue`);
  }
  return resolved;
}

function bundleHolds(dir: string, where: CatalogueLocation): boolean {
  try {
    return fs.readFileSync(path.join(dir, BUNDLED_FROM), 'utf8') === portrayalUrl(where);
  } catch {
    return false;
  }
}

/**
 * The notice the IHO's Permission No 17/2026 asks for wherever its S-101
 * catalogues are passed on, word for word.
 */
export const IHO_S101_NOTICE =
  "Material from IHO S-101 ENC Product Specification Edition 2.1.0. – November 2026 (Portrayal Catalogue & Feature Catalogue) is reproduced with the permission of the IHO Secretariat (Permission No 17/2026) acting for the International Hydrographic Organization (IHO), which does not accept responsibility for the correctness of the material as reproduced: in case of doubt, the IHO's authentic text shall prevail. The incorporation of material sourced from IHO shall not be construed as constituting an endorsement by IHO of this product.";

/**
 * Downloads the S-101 portrayal and feature catalogues, unmodified, into
 * `dir` with the IHO's notice, for the package to ship, so a server packs
 * them without internet. Only the files the portrayal catalogue lists are
 * kept. A folder that already holds this location's files is left as it is.
 */
export async function bundleS101Catalogue(options: {
  dir: string;
  fetchText: FetchText;
  source?: string;
}): Promise<void> {
  const where = location('S-101', options.source);
  if (bundleHolds(options.dir, where)) {
    return;
  }
  const files = new Map<string, string>();
  const featureCatalogue = await options.fetchText(
    new URL(where.featureCatalogue, where.source).href
  );
  await buildCatalogue({
    readPortrayal: async (file) => {
      const text = await options.fetchText(new URL(where.portrayal + file, where.source).href);
      files.set(file, text);
      return text;
    },
    featureCatalogue,
    hostLua: await hostLua()
  });
  const part = `${options.dir}.part`;
  await fsp.rm(part, { recursive: true, force: true });
  for (const [file, text] of files) {
    const target = bundledPortrayalFile(part, file);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, text);
  }
  await fsp.writeFile(path.join(part, BUNDLED_FC), featureCatalogue);
  await fsp.writeFile(
    path.join(part, BUNDLED_NOTICE),
    `${IHO_S101_NOTICE}\n\nThe official version of the catalogues is the one in the IHO GI Registry (https://registry.iho.int).\n`
  );
  await fsp.writeFile(path.join(part, BUNDLED_FROM), portrayalUrl(where));
  await fsp.rm(options.dir, { recursive: true, force: true });
  await fsp.rename(part, options.dir);
}

export interface S100CatalogueOptions {
  product: CatalogueProduct;
  dataDir: string;
  userAgent: string;
  /**
   * Base URL holding `PC/S102_Portrayal/`, `FC/S-102_FC.xml` and the same for
   * S-104 and S-111; for S-101, the IHO's two S-101 repositories at their
   * commits; for S-122, `PC/2.0.0/` and its 2.0.0 feature catalogue.
   */
  source?: string;
  fetchText?: FetchText;
  /**
   * A folder `bundleS101Catalogue` wrote: the catalogue is packed from it, with
   * no download. Only for a catalogue of the location's edition.
   */
  bundled?: string;
  log?: (message: string) => void;
}

/**
 * The portrayal catalogue a plotter needs to draw a product's charts,
 * packed by the s-100 library into one JSON file in the data dir.
 */
export class S100Catalogue {
  readonly file: string;
  private building: Promise<void> | null = null;
  private lastError: string | null = null;
  // Packed in this run but not yet recorded on disk.
  private markerPending = false;

  constructor(private readonly options: S100CatalogueOptions) {
    this.file = path.join(
      options.dataDir,
      `${compact(options.product).toLowerCase()}-catalogue`,
      CATALOGUE_FILE
    );
  }

  /** Whether a catalogue is there to serve, packed by this or an earlier library release. */
  ready(): boolean {
    return fs.existsSync(this.file);
  }

  /** Whether the catalogue there was packed by the library this plugin runs. */
  current(): boolean {
    try {
      return fs.readFileSync(this.packedByFile, 'utf8') === this.packedBy && this.ready();
    } catch {
      return false;
    }
  }

  /** Whether this run packed the catalogue there but could not record it yet; `ensure()` records it, without a download. */
  unrecorded(): boolean {
    return this.markerPending && this.ready();
  }

  /** Why the last download failed, until one succeeds. */
  error(): string | null {
    return this.lastError;
  }

  /** Whether a download, or recording one, is under way. */
  downloading(): boolean {
    return this.building !== null;
  }

  /** Whether the catalogue is packed from the files the plugin ships, so it needs no internet. */
  bundled(): boolean {
    const dir = this.options.bundled;
    return dir !== undefined && bundleHolds(dir, this.where);
  }

  /**
   * Downloads and packs the catalogue unless it is current or on its way. One
   * packed by an earlier release is served until its replacement is in place.
   */
  ensure(): Promise<void> {
    // A marker write shares the build's slot, so overlapping asks never start
    // a download while one is being recorded. They wait for it rather than
    // read the marker, which can be on disk before its write has finished.
    if (this.building) {
      return this.building;
    }
    if (this.current()) {
      return Promise.resolve();
    }
    this.building = (this.unrecorded() ? this.writeMarker() : this.build()).finally(() => {
      this.building = null;
    });
    return this.building;
  }

  private async build(): Promise<void> {
    const { product } = this.options;
    const where = this.where;
    const fetchText = this.options.fetchText ?? this.fetchText.bind(this);
    const bundled = this.bundled() ? this.options.bundled : undefined;
    try {
      const catalogue = await buildCatalogue(
        bundled === undefined
          ? {
              readPortrayal: (file) =>
                fetchText(new URL(where.portrayal + file, where.source).href),
              featureCatalogue: await fetchText(new URL(where.featureCatalogue, where.source).href),
              hostLua: await hostLua()
            }
          : {
              readPortrayal: (file) => fsp.readFile(bundledPortrayalFile(bundled, file), 'utf8'),
              featureCatalogue: await fsp.readFile(path.join(bundled, BUNDLED_FC), 'utf8'),
              hostLua: await hostLua()
            }
      );
      const dir = path.dirname(this.file);
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, 'CACHEDIR.TAG'), cachedirTag(product));
      const part = `${this.file}.part`;
      await fsp.writeFile(part, JSON.stringify(catalogue));
      await fsp.rename(part, this.file);
      await this.writeMarker();
      this.lastError = null;
      this.options.log?.(
        `${product} portrayal catalogue ready: ${String(Object.keys(catalogue.rules).length)} rules, ${String(Object.keys(catalogue.symbols).length)} symbols`
      );
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.options.log?.(`${product} portrayal catalogue download failed: ${this.lastError}`);
      throw err;
    }
  }

  // A catalogue in place is served whether or not its marker could be
  // written; without the marker, it would be downloaded again on every ask.
  private async writeMarker(): Promise<void> {
    try {
      await fsp.writeFile(this.packedByFile, this.packedBy);
      this.markerPending = false;
    } catch (err) {
      if (!this.markerPending) {
        this.options.log?.(
          `${this.options.product} portrayal catalogue: cannot record which library packed it: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      this.markerPending = true;
    }
  }

  private get where(): CatalogueLocation {
    return location(this.options.product, this.options.source);
  }

  private get packedBy(): string {
    return `${LIBRARY_VERSION} ${portrayalUrl(this.where)}`;
  }

  private get packedByFile(): string {
    return path.join(path.dirname(this.file), PACKED_BY_FILE);
  }

  private async fetchText(url: string): Promise<string> {
    const response = await fetch(url, {
      headers: { 'User-Agent': this.options.userAgent },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    if (!response.ok) {
      throw new Error(`${url}: HTTP ${String(response.status)}`);
    }
    return response.text();
  }
}
