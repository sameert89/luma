import { expect, test } from 'vitest'
import { slices } from './chart'

test('file chart caps entries and includes omitted bytes in the remaining slice', () => {
  const rows = Array.from({ length: 10 }, (_, id) => ({
    id,
    folderId: 1,
    kind: 'video',
    name: String(id),
    bytes: 100_000_000,
  }))
  const chart = slices(rows, true, 1_000_000_000)
  expect(chart).toHaveLength(9)
  expect(chart.at(-1)).toEqual({ start: 80, percent: 20, size: 200_000_000 })
  expect(slices([{ ...rows[0], bytes: 700 }], true, 700)).toEqual([
    { row: { ...rows[0], bytes: 700 }, start: 0, percent: 100, size: 700 },
  ])
  expect(slices([], false, 0)).toEqual([])
})
