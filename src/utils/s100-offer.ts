/**
 * The `chartsProviderS100` offer: the S-100 charts served here (S-101 cells,
 * S-102, S-104, S-111 and S-122 datasets) with the paths of their files, so a
 * peer plugin in the same server reads them in place, as the ENC store offers
 * S-57 cells. See `docs/s100.md`.
 */

import type { ChartProvider, ChartsProviderS100Api, S100ChartInfo } from '../types.js';
import { S101_PRODUCT } from './s100-exchange-set.js';

export const S100_PROPERTY = 'chartsProviderS100';
export const S100_API_VERSION = 1;

/** Listeners kept across restarts of the plugin, like the offer itself. */
export class S100ChangeHub {
  private readonly listeners = new Set<(chartId?: string) => void>();

  subscribe(listener: (chartId?: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  notify(chartId?: string): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(chartId);
      } catch (err) {
        console.error(`An S-100 chart listener failed: ${String(err)}`);
      }
    }
  }
}

const absolute = (paths: Map<string, string>, file: string): string => paths.get(file) ?? file;

export function s100ChartInfo(id: string, provider: ChartProvider): S100ChartInfo | undefined {
  const common = {
    id,
    name: provider.name,
    ...(provider.bounds !== undefined ? { bounds: [...provider.bounds] } : {})
  };
  const s101 = provider._s101;
  if (s101) {
    return {
      ...common,
      product: S101_PRODUCT,
      root: s101.root,
      cells: s101.cells.map((cell) => ({
        ...cell,
        bounds: [...cell.bounds],
        files: [...cell.files],
        paths: cell.files.map((file) => absolute(s101.paths, file))
      }))
    };
  }
  const set = provider._datasets;
  if (set) {
    return {
      ...common,
      product: set.product,
      root: set.root,
      datasets: set.datasets.map((dataset) => ({
        ...dataset,
        bounds: [...dataset.bounds],
        ...(dataset.temporalExtent ? { temporalExtent: { ...dataset.temporalExtent } } : {}),
        path: absolute(set.paths, dataset.file)
      })),
      ...(set.instants ? { instants: [...set.instants] } : {})
    };
  }
  return undefined;
}

/** The offer over the charts served at the time of each read. */
export const s100ChartsOf = (
  charts: () => Record<string, ChartProvider>,
  hub: S100ChangeHub
): ChartsProviderS100Api => ({
  apiVersion: S100_API_VERSION,
  charts: () =>
    Object.entries(charts()).flatMap(([id, provider]) => {
      const info = s100ChartInfo(id, provider);
      return info ? [info] : [];
    }),
  onChange: (listener) => hub.subscribe(listener)
});
