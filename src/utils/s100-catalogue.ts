import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildCatalogue } from '@dirkwa/s-100/catalogue';

const require = createRequire(import.meta.url);

/**
 * OpenS100 (the S-100 expert team's reference viewer) carries the IHO
 * portrayal and feature catalogues of each product. They cannot ship with
 * the plugin, so each server fetches the ones it needs once, from here.
 */
export const S100_CATALOGUE_SOURCE =
  'https://raw.githubusercontent.com/S-100ExpertTeam/OpenS100/main/ProgramData/';

/** The products drawn with an IHO portrayal catalogue. */
export type CatalogueProduct = 'S-101' | 'S-102' | 'S-104' | 'S-111' | 'S-122';

const CATALOGUE_FILE = 'catalogue.json';
// Which library release packed the catalogue: a new one may pack more (the
// feature catalogue's names, say) or a new host.lua, so it packs again.
const PACKED_BY_FILE = 'packed-by';
const LIBRARY_VERSION = (require('@dirkwa/s-100/package.json') as { version: string }).version;
const FETCH_TIMEOUT_MS = 60_000;

/** `S-102` to `S102`, as OpenS100 and the cache folders name a product. */
const compact = (product: CatalogueProduct): string => product.replace('-', '');

// Marks the folder as a rebuildable cache, so backup tools can skip it.
const cachedirTag = (product: CatalogueProduct): string =>
  `Signature: 8a477f597d28d172789f06886806bc55\n# The ${product} portrayal catalogue; it is downloaded again when needed.\n`;

export type FetchText = (url: string) => Promise<string>;

export interface S100CatalogueOptions {
  product: CatalogueProduct;
  dataDir: string;
  userAgent: string;
  /** Base URL holding `PC/S101_Portrayal/`, `FC/S-101_FC.xml` and the same for the other products. */
  source?: string;
  fetchText?: FetchText;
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
      return fs.readFileSync(this.packedByFile, 'utf8') === LIBRARY_VERSION && this.ready();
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
    const source = this.options.source ?? S100_CATALOGUE_SOURCE;
    const fetchText = this.options.fetchText ?? this.fetchText.bind(this);
    const portrayalDir = `PC/${compact(product)}_Portrayal/`;
    try {
      const catalogue = await buildCatalogue({
        readPortrayal: (file) => fetchText(new URL(portrayalDir + file, source).href),
        featureCatalogue: await fetchText(new URL(`FC/${product}_FC.xml`, source).href),
        hostLua: await fsp.readFile(require.resolve('@dirkwa/s-100/lua/host.lua'), 'utf8')
      });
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
      await fsp.writeFile(this.packedByFile, LIBRARY_VERSION);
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
