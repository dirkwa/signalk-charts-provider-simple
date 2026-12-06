import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildCatalogue } from '@dirkwa/s-100/catalogue';

const require = createRequire(import.meta.url);

/**
 * OpenS100 (the S-100 expert team's reference viewer) carries the IHO S-101
 * portrayal and feature catalogues. They cannot ship with the plugin, so each
 * server fetches them once, from here.
 */
export const S101_CATALOGUE_SOURCE =
  'https://raw.githubusercontent.com/S-100ExpertTeam/OpenS100/main/ProgramData/';
const PORTRAYAL_DIR = 'PC/S101_Portrayal/';
const FEATURE_CATALOGUE = 'FC/S-101_FC.xml';

const CACHE_DIR = 's101-catalogue';
const CATALOGUE_FILE = 'catalogue.json';
const FETCH_TIMEOUT_MS = 60_000;
// Marks the folder as a rebuildable cache, so backup tools can skip it.
const CACHEDIR_TAG =
  'Signature: 8a477f597d28d172789f06886806bc55\n# The S-101 portrayal catalogue; it is downloaded again when needed.\n';

export type FetchText = (url: string) => Promise<string>;

export interface S101CatalogueOptions {
  dataDir: string;
  userAgent: string;
  /** Base URL holding `PC/S101_Portrayal/` and `FC/S-101_FC.xml`. */
  source?: string;
  fetchText?: FetchText;
  log?: (message: string) => void;
}

/**
 * The S-101 portrayal catalogue a plotter needs to draw S-101 charts, packed
 * by the s-100 library into one JSON file in the data dir.
 */
export class S101Catalogue {
  readonly file: string;
  private building: Promise<void> | null = null;
  private lastError: string | null = null;

  constructor(private readonly options: S101CatalogueOptions) {
    this.file = path.join(options.dataDir, CACHE_DIR, CATALOGUE_FILE);
  }

  ready(): boolean {
    return fs.existsSync(this.file);
  }

  /** Why the last download failed, until one succeeds. */
  error(): string | null {
    return this.lastError;
  }

  downloading(): boolean {
    return this.building !== null;
  }

  /** Downloads and packs the catalogue unless it is there or on its way. */
  ensure(): Promise<void> {
    if (this.ready()) {
      return Promise.resolve();
    }
    this.building ??= this.build().finally(() => {
      this.building = null;
    });
    return this.building;
  }

  private async build(): Promise<void> {
    const source = this.options.source ?? S101_CATALOGUE_SOURCE;
    const fetchText = this.options.fetchText ?? this.fetchText.bind(this);
    try {
      const catalogue = await buildCatalogue({
        readPortrayal: (file) => fetchText(new URL(PORTRAYAL_DIR + file, source).href),
        featureCatalogue: await fetchText(new URL(FEATURE_CATALOGUE, source).href),
        hostLua: await fsp.readFile(require.resolve('@dirkwa/s-100/lua/host.lua'), 'utf8')
      });
      const dir = path.dirname(this.file);
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, 'CACHEDIR.TAG'), CACHEDIR_TAG);
      const part = `${this.file}.part`;
      await fsp.writeFile(part, JSON.stringify(catalogue));
      await fsp.rename(part, this.file);
      this.lastError = null;
      this.options.log?.(
        `S-101 portrayal catalogue ready: ${String(Object.keys(catalogue.rules).length)} rules, ${String(Object.keys(catalogue.symbols).length)} symbols`
      );
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.options.log?.(`S-101 portrayal catalogue download failed: ${this.lastError}`);
      throw err;
    }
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
