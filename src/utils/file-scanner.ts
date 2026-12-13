import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import type { ScannedChart } from '../types.js';
import { isOnlineChartFile, readOnlineChartFile } from './online-charts.js';
import { PMTilesReader } from './pmtiles-reader.js';
import { isTileFolder } from '../charts-loader.js';
import {
  encodingOf,
  isSetRootFolder,
  readExchangeSets,
  S101_PRODUCT
} from './s100-exchange-set.js';

interface ChartMetadata {
  name?: string;
  format?: string;
  type?: string;
}

function getChartName(filePath: string): string | null {
  try {
    const db = new DatabaseSync(filePath, { readOnly: true });

    try {
      const row = db.prepare("SELECT value FROM metadata WHERE name = 'name'").get() as
        { value: string } | undefined;
      return row ? row.value : null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

async function getPmtilesChartName(filePath: string): Promise<string | null> {
  try {
    const reader = await PMTilesReader.open(filePath);
    try {
      return typeof reader.metadata.name === 'string' ? reader.metadata.name : null;
    } finally {
      await reader.close();
    }
  } catch {
    return null;
  }
}

function readMetadataJson(dirPath: string): ChartMetadata | null {
  try {
    const metadataPath = path.join(dirPath, 'metadata.json');
    if (fs.existsSync(metadataPath)) {
      return JSON.parse(fs.readFileSync(metadataPath, 'utf-8')) as ChartMetadata;
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Whether a folder is one chart, as the chart loader reads it (a tile folder
 * before an exchange set with S-101 cells or HDF5 datasets), and its metadata if it has any,
 * so a catalog is parsed once per folder.
 */
async function chartDirectory(
  dirPath: string
): Promise<
  { isChart: false } | { isChart: true; metadata: ChartMetadata | null; chartsInside?: boolean }
> {
  const metadata = readMetadataJson(dirPath);
  if (metadata) {
    return { isChart: true, metadata };
  }
  // The loader takes a tile folder before an exchange set, and reads nothing inside it.
  if (await isTileFolder(dirPath)) {
    return { isChart: true, metadata: null };
  }
  // The loader also serves an exchange set whose metadata.json it cannot read.
  const products = await readExchangeSets(dirPath);
  if (products) {
    return {
      isChart: true,
      metadata: products.s101
        ? { format: 'iso8211', type: S101_PRODUCT }
        : {
            format: [...new Set(products.datasets.map((set) => encodingOf(set.product)))].join(
              ', '
            ),
            type: products.datasets.map((set) => set.product).join(', ')
          },
      // As in the loader, a set of dataset products alone does not hide the charts beside it.
      chartsInside: !products.s101
    };
  }
  return fs.existsSync(path.join(dirPath, 'metadata.json'))
    ? { isChart: true, metadata: null }
    : { isChart: false };
}

export async function scanChartsRecursively(
  basePath: string,
  currentPath: string = basePath,
  /** Whether `currentPath` is an exchange set's folder (see the chart loader). */
  inSet = false
): Promise<ScannedChart[]> {
  const charts: ScannedChart[] = [];

  if (!fs.existsSync(currentPath)) {
    return charts;
  }

  const entries = await fs.promises.readdir(currentPath, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(currentPath, entry.name);

    if (entry.isDirectory()) {
      if (
        entry.name.startsWith('.') ||
        entry.name === 'node_modules' ||
        (inSet && isSetRootFolder(entry.name))
      ) {
        continue;
      }

      const dir = await chartDirectory(fullPath);
      if (dir.isChart) {
        const metadata = dir.metadata;
        if (metadata) {
          const relativePath = path.relative(basePath, fullPath);
          const folder = path.dirname(relativePath) || '/';
          const stats = await fs.promises.stat(fullPath);

          charts.push({
            name: entry.name,
            chartName: metadata.name ?? entry.name,
            size: null,
            path: fullPath,
            relativePath: relativePath,
            folder: folder === '.' ? '/' : folder,
            dateCreated: stats.birthtimeMs,
            dateModified: stats.mtimeMs,
            enabled: true,
            format: metadata.format ?? 'pbf',
            type: metadata.type ?? 'tilelayer',
            isDirectory: true
          });
        }
        if (!dir.chartsInside) {
          continue;
        }
      }

      const subCharts = await scanChartsRecursively(basePath, fullPath, dir.isChart);
      charts.push(...subCharts);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.mbtiles') || /\.pmtiles$/i.test(entry.name))
    ) {
      const stats = await fs.promises.stat(fullPath);
      const relativePath = path.relative(basePath, fullPath);
      const folder = path.dirname(relativePath) || '/';

      const chartName = /\.pmtiles$/i.test(entry.name)
        ? await getPmtilesChartName(fullPath)
        : getChartName(fullPath);

      charts.push({
        name: entry.name,
        chartName: chartName,
        size: stats.size,
        path: fullPath,
        relativePath: relativePath,
        folder: folder === '.' ? '/' : folder,
        dateCreated: stats.birthtimeMs,
        dateModified: stats.mtimeMs,
        enabled: true
      });
    } else if (entry.isFile() && isOnlineChartFile(entry.name)) {
      // An unreadable file is still listed, so it can be seen and deleted.
      const file = readOnlineChartFile(fullPath);
      const stats = await fs.promises.stat(fullPath);
      const relativePath = path.relative(basePath, fullPath);
      const folder = path.dirname(relativePath) || '/';
      charts.push({
        name: entry.name,
        chartName: file?.name ?? entry.name,
        size: null,
        path: fullPath,
        relativePath,
        folder: folder === '.' ? '/' : folder,
        dateCreated: stats.birthtimeMs,
        dateModified: stats.mtimeMs,
        enabled: true,
        online: file
          ? {
              catalogId: file.catalogId,
              ...(file.custom ? { custom: file.custom } : {}),
              ...(file.mask ? { mask: file.mask } : {})
            }
          : { catalogId: '', unreadable: true }
      });
    }
  }

  return charts;
}

export function getUniqueFolders(charts: ScannedChart[]): string[] {
  const folders = new Set<string>();

  for (const chart of charts) {
    folders.add(chart.folder);
  }

  return Array.from(folders).sort();
}

export async function scanAllFolders(
  basePath: string,
  currentPath: string = basePath,
  /** Whether `currentPath` is an exchange set's folder (see the chart loader). */
  inSet = false
): Promise<string[]> {
  const folders: string[] = [];

  if (!fs.existsSync(currentPath)) {
    return folders;
  }

  const entries = await fs.promises.readdir(currentPath, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (
        entry.name.startsWith('.') ||
        entry.name === 'node_modules' ||
        (inSet && isSetRootFolder(entry.name))
      ) {
        continue;
      }

      const fullPath = path.join(currentPath, entry.name);
      const relativePath = path.relative(basePath, fullPath);

      const dir = await chartDirectory(fullPath);
      if (dir.isChart && !dir.chartsInside) {
        continue;
      }

      folders.push(relativePath || '/');

      const subFolders = await scanAllFolders(basePath, fullPath, dir.isChart);
      folders.push(...subFolders);
    }
  }

  return folders;
}
