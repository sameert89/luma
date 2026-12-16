import type { Filters } from './api'

// Tag groups repeat multi-tag items, but Flick navigates by one unique media ID.
export function flickFilters(input: Filters): Filters {
  const value = { ...input }
  delete value.availability
  if (!value.folderId && !value.folders?.length) delete value.recursive
  if (value.sort === 'shuffle') delete value.order
  const singleType = !!value.mediaType && value.mediaType !== 'motion'
  if (value.groupBy === 'tag' || value.groupBy === 'none' || (value.groupBy === 'type' && singleType))
    delete value.groupBy
  if (!value.tag?.length) delete value.tagMode
  return value
}
