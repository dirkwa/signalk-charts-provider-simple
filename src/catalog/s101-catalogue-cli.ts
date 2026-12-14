/**
 * Puts the IHO's S-101 portrayal and feature catalogues into
 * `assets/s101-catalogue/` before the package is published, so servers draw
 * S-101 charts without first downloading them. Not shipped itself.
 */

import { fileURLToPath } from 'node:url';
import { bundleS101Catalogue } from '../utils/s100-catalogue.js';

const FETCH_TIMEOUT_MS = 60_000;
const USER_AGENT =
  'signalk-charts-provider-simple (+https://github.com/dirkwa/signalk-charts-provider-simple)';

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${String(response.status)}`);
  }
  return response.text();
}

const dir = fileURLToPath(new URL('../../assets/s101-catalogue', import.meta.url));
await bundleS101Catalogue({ dir, fetchText });
console.log(`S-101 catalogue in ${dir}`);
