// A chart's tile URLs carry a version of its file and of the plugin (`?v=`), so a file
// replaced under the same chart id gets new URLs, and a client that reads the chart list
// again draws none of its old tiles. Asked for without it, or with an old one (a client
// that builds its own URLs, a page loaded before the update), a tile must be checked
// again on each use; its ETag makes that a 304.

import { createHash } from 'node:crypto';

export const VERSIONED_TILE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const UNVERSIONED_TILE_CACHE_CONTROL = 'no-cache';

export interface TileRequest {
  version?: string | undefined;
  ifNoneMatch?: string | undefined;
}

export interface TileCaching {
  headers: Record<string, string>;
  notModified: boolean;
}

const versions = new Map<string, string>();

// A short hash: the URL neither grows nor shows the file's inode.
export function tileVersion(source: string | undefined): string | undefined {
  if (source === undefined) {
    return undefined;
  }
  let version = versions.get(source);
  if (version === undefined) {
    version = createHash('sha1').update(source).digest('hex').slice(0, 12);
    versions.set(source, version);
  }
  return version;
}

export function versionedTileUrl(url: string, version: string | undefined): string {
  if (version === undefined) {
    return url;
  }
  return `${url}${url.includes('?') ? '&' : '?'}v=${version}`;
}

// An entity tag is quoted and may itself hold commas or `*`, so the tags are matched, not
// split. If-None-Match compares weakly, so a `W/` before a tag does not matter.
function matchesEtag(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) {
    return false;
  }
  if (ifNoneMatch.trim() === '*') {
    return true;
  }
  return ifNoneMatch.match(/"[^"]*"/g)?.includes(etag) ?? false;
}

// Without a version there is no ETag here: `res.sendFile` gives a tile file its own, and its own 304.
export function tileCaching(version: string | undefined, request: TileRequest = {}): TileCaching {
  if (version === undefined) {
    return { headers: { 'Cache-Control': UNVERSIONED_TILE_CACHE_CONTROL }, notModified: false };
  }
  const etag = `"${version}"`;
  return {
    headers: {
      'Cache-Control':
        request.version === version ? VERSIONED_TILE_CACHE_CONTROL : UNVERSIONED_TILE_CACHE_CONTROL,
      ETag: etag
    },
    notModified: matchesEtag(request.ifNoneMatch, etag)
  };
}
