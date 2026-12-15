import type { components } from '../../lib/api/generated'
type Row = components['schemas']['StorageEntry']
export function bytes(n: number) {
  const i = Math.min(5, Math.floor(Math.log(Math.max(1, n)) / Math.log(1000)))
  return Number((n / 1000 ** i).toFixed(2)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB', 'PB'][i]
}
export function slices(rows: Row[], files: boolean, total: number) {
  const result: { row?: Row; start: number; size: number; percent: number }[] = []
  if (!total) return result
  let used = 0
  for (const row of rows.slice(0, files ? 8 : 6)) {
    if (files && row.bytes < 100_000_000) break
    result.push({ row, start: (used / total) * 100, size: row.bytes, percent: (row.bytes / total) * 100 })
    used += row.bytes
  }
  if (total > used)
    result.push({ start: (used / total) * 100, size: total - used, percent: ((total - used) / total) * 100 })
  return result
}
