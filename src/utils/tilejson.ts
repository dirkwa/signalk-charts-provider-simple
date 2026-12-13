import type { ChartProvider, VectorLayer } from '../types.js';

/** A chart as a TileJSON 3.0.0 document, the source MapLibre and Mapbox GL read. */
export interface TileJson {
  tilejson: '3.0.0';
  name: string;
  description?: string;
  attribution?: string;
  tiles: string[];
  scheme: 'xyz';
  minzoom?: number;
  maxzoom?: number;
  bounds?: number[];
  /** Every layer and its fields, from the chart's own metadata. */
  vector_layers?: VectorLayer[];
}

/** TileJSON bounds must not wrap the antimeridian: a box across it spans every longitude. */
function tileJsonBounds(bounds: number[]): number[] {
  const [west, south, east, north] = bounds;
  return west > east ? [-180, south, 180, north] : bounds;
}

/**
 * The TileJSON of a chart served from a local file, with `tileUrl` as its
 * tile template; null for an online chart, whose tiles a plotter fetches
 * from the chart's own provider.
 */
export function tileJson(provider: ChartProvider, tileUrl: string): TileJson | null {
  if (
    provider._fileFormat === 'online' ||
    provider._fileFormat === 's101' ||
    provider._fileFormat === 'hdf5' ||
    provider._fileFormat === 'gml'
  ) {
    return null;
  }
  const metadata = provider._mbtilesHandle?.getInfo() ?? provider._pmtilesHandle?.metadata;
  const attribution = metadata?.attribution ?? provider._attribution;
  const vectorLayers = metadata?.vector_layers ?? provider._vectorLayers;
  return {
    tilejson: '3.0.0',
    name: provider.name,
    ...(provider.description ? { description: provider.description } : {}),
    ...(typeof attribution === 'string' && attribution ? { attribution } : {}),
    tiles: [tileUrl],
    // The tile route serves XYZ rows whatever the file stores.
    scheme: 'xyz',
    ...(provider.minzoom !== undefined ? { minzoom: provider.minzoom } : {}),
    ...(provider.maxzoom !== undefined ? { maxzoom: provider.maxzoom } : {}),
    ...(provider.bounds ? { bounds: tileJsonBounds(provider.bounds) } : {}),
    ...(Array.isArray(vectorLayers) && vectorLayers.length > 0
      ? { vector_layers: vectorLayers }
      : {})
  };
}
