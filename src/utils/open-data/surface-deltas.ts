/** Where each chart identifier's file or folder lies, resolved. */
export type ChartPaths = ReadonlyMap<string, string>;

/**
 * The identifiers to announce after depth surfaces in `folder` changed:
 * every identifier whose chart now lies elsewhere, or is gone, since the
 * loader hands an identifier a collision freed to another exchange set, and
 * every identifier served from `folder`, whose content may have changed.
 */
export function surfaceChartsToAnnounce(
  before: ChartPaths,
  after: ChartPaths,
  folder: string | undefined
): string[] {
  const ids = new Set([...before.keys(), ...after.keys()]);
  return [...ids].filter((id) => {
    const now = after.get(id);
    return before.get(id) !== now || (folder !== undefined && now === folder);
  });
}
