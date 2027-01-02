/**
 * Copies an area of a kept online chart into an MBTiles file of its own, for
 * the browser to download: the tiles a chart plotter without internet, or
 * one that is not on this server, can show. Only charts whose catalog entry
 * sets `offline.export` are offered, since passing a copy on asks more of a
 * license than keeping one.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { areaBlocks, areaReserveBytes, type AreaBbox } from './online-area-download.js';
import type { AreaExportInput, AreaExportResult } from './online-area-export-worker.js';
import type { ExportTerms, OnlineTileStore, TileBlock } from './online-tile-cache.js';
import { formatBytes } from './format-bytes.js';

/** How long a file waits to be downloaded. */
const KEEP_MS = 60 * 60 * 1000;
const MAX_LAT = 85.0511;

export interface AreaExportRequest {
  catalogId: string;
  name: string;
  description: string;
  terms: ExportTerms;
  bbox: AreaBbox;
  minzoom: number;
  maxzoom: number;
}

export interface AreaExportJob {
  id: string;
  catalogId: string;
  status: 'building' | 'ready' | 'failed';
  /** What the browser saves the file as. */
  fileName: string;
  tiles: number;
  bytes: number;
  error?: string;
}

export class AreaExportError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

const clampLat = (lat: number): number => Math.min(MAX_LAT, Math.max(-MAX_LAT, lat));

/** The metadata rows known before the tiles are; the format and zooms come from the tiles. */
export function exportMetadata(
  { name, description, terms, bbox }: AreaExportRequest,
  now = new Date()
): [string, string][] {
  const [west, south, east, north] = bbox;
  // An area across the antimeridian spans every longitude in MBTiles' bounds.
  const [left, right] = west <= east ? [west, east] : [-180, 180];
  const bounds = [left, clampLat(south), right, clampLat(north)];
  return [
    ['name', name],
    [
      'description',
      `${description} Copied on ${now.toISOString().slice(0, 10)}. Source: ${terms.attribution}. License: ${terms.license}. Not for navigation.`
    ],
    ['attribution', `${terms.attribution}. Not for navigation.`],
    ['license', `${terms.license}, ${terms.licenseUrl}`],
    ['type', 'baselayer'],
    ['version', '1'],
    ['bounds', bounds.map((v) => v.toFixed(6)).join(',')]
  ];
}

interface Current {
  job: AreaExportJob;
  file: string;
  worker: Worker | null;
  expiry: NodeJS.Timeout | null;
  /** Downloads reading the file: it keeps its space until they end, even once deleted. */
  transfers: number;
}

/** Builds one file at a time and keeps the last until it is downloaded, replaced or an hour old. */
export class AreaExporter {
  private current: Current | null = null;

  constructor(
    private readonly store: OnlineTileStore,
    private readonly dir: string,
    private readonly freeBytes: () => number | null,
    private readonly sizeBytes: () => number | null
  ) {
    // Files an earlier run left behind; one still being written goes with the next start.
    this.removeFile(dir);
  }

  start(req: AreaExportRequest): AreaExportJob {
    if (this.current?.job.status === 'building') {
      throw new AreaExportError('Another export is being prepared; try again in a moment', 409);
    }
    const blocks = areaBlocks(req.bbox, req.minzoom, req.maxzoom);
    const { tiles, bytes } = this.measure(req.catalogId, blocks);
    if (tiles === 0) {
      throw new AreaExportError(
        'No tiles of this area are kept at these zoom levels; download the area first',
        404
      );
    }
    const unused = this.freeBytes();
    // The export this one replaces makes room, but stays until this one can start.
    const free = unused === null ? null : unused + this.currentFileBytes();
    const reserve = areaReserveBytes(this.sizeBytes());
    if (free !== null && free - bytes < reserve) {
      throw new AreaExportError(
        `The export needs about ${formatBytes(bytes)}, but the server's disk has ${formatBytes(free)} free and ${formatBytes(reserve)} of that is kept for the server`,
        507
      );
    }
    this.discard();
    fs.mkdirSync(this.dir, { recursive: true });
    const id = randomUUID();
    const current: Current = {
      job: {
        id,
        catalogId: req.catalogId,
        status: 'building',
        fileName: `${req.catalogId}-z${String(req.minzoom)}-${String(req.maxzoom)}.mbtiles`,
        tiles,
        bytes
      },
      file: path.join(this.dir, `${id}.mbtiles`),
      worker: null,
      expiry: null,
      transfers: 0
    };
    this.current = current;
    try {
      this.build(current, {
        source: this.store.file(req.catalogId),
        target: current.file,
        blocks,
        metadata: exportMetadata(req)
      });
    } catch (err) {
      // A thread that cannot be started must not hold up the next export.
      this.discard();
      throw err;
    }
    return current.job;
  }

  get(id: string): AreaExportJob | null {
    return this.current?.job.id === id ? this.current.job : null;
  }

  /** The finished file, or null while it is being written or once it is gone. */
  file(id: string): string | null {
    return this.get(id)?.status === 'ready' ? (this.current?.file ?? null) : null;
  }

  /** The chart's tiles are being read, so its tile file must stay. */
  isBuilding(catalogId: string): boolean {
    return this.current?.job.status === 'building' && this.current.job.catalogId === catalogId;
  }

  /** Counts a download of the file; the returned function says that it ended. */
  transferStarted(id: string): () => void {
    const { current } = this;
    if (current?.job.id !== id) {
      return () => undefined;
    }
    current.transfers++;
    return () => {
      current.transfers--;
    };
  }

  finished(id: string): void {
    if (this.get(id)) {
      this.discard();
    }
  }

  async stop(catalogId?: string): Promise<void> {
    const { current } = this;
    if (!current || (catalogId !== undefined && current.job.catalogId !== catalogId)) {
      return;
    }
    await current.worker?.terminate();
    if (this.current === current) {
      this.discard();
    }
  }

  private measure(catalogId: string, blocks: TileBlock[]): { tiles: number; bytes: number } {
    try {
      return this.store.measure(catalogId, blocks);
    } catch {
      // Reading a damaged file moves it aside, so its tiles are gone.
      throw new AreaExportError(
        "The chart's kept tiles could not be read; download the area again",
        500
      );
    }
  }

  private build(current: Current, input: AreaExportInput): void {
    const settle = (error: string | null): void => {
      if (current.job.status !== 'building') {
        return;
      }
      current.worker = null;
      if (error === null) {
        current.job.status = 'ready';
        current.expiry = setTimeout(() => {
          this.finished(current.job.id);
        }, KEEP_MS).unref();
      } else {
        current.job.status = 'failed';
        current.job.error = error;
        this.removeFile(current.file);
      }
    };
    const worker = new Worker(new URL('./online-area-export-worker.js', import.meta.url), {
      workerData: input
    });
    current.worker = worker;
    worker.once('message', ({ tiles, bytes }: AreaExportResult) => {
      Object.assign(current.job, { tiles, bytes });
    });
    worker.once('error', (err) => {
      settle(err instanceof Error ? err.message : String(err));
    });
    // Only the exit says that the worker has let go of both files.
    worker.once('exit', (code) => {
      settle(code === 0 ? null : 'Preparing the export stopped');
    });
  }

  private currentFileBytes(): number {
    return this.current?.transfers === 0
      ? (fs.statSync(this.current.file, { throwIfNoEntry: false })?.size ?? 0)
      : 0;
  }

  private discard(): void {
    const { current } = this;
    this.current = null;
    if (!current) {
      return;
    }
    if (current.expiry) {
      clearTimeout(current.expiry);
    }
    this.removeFile(current.file);
  }

  private removeFile(target: string): void {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      // Still open on Windows: the next start clears the folder.
    }
  }
}
