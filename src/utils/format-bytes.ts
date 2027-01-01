/** `bytes` for a message: gigabytes with one decimal from 1 GB, whole megabytes below. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) {
    return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  }
  return `${String(Math.max(1, Math.round(bytes / 1024 ** 2)))} MB`;
}
