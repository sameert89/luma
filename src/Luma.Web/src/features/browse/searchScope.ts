import { useQuery } from '@tanstack/react-query'
import { t } from '../../lib/i18n'
import type { SearchSuggestion } from '../../components/ui/SearchHeader'
import { queryString, request, type Filters } from './api'

export function selectedFolders(value: Filters) {
  return value.folderId ? [value.folderId] : (value.folders ?? [])
}

export function removeFolder(value: Filters, id: number): Filters {
  const remaining = selectedFolders(value).filter(folder => folder !== id)
  return {
    ...value,
    folderId: undefined,
    folders: remaining.length ? remaining : undefined,
    recursive: remaining.length ? value.recursive : undefined,
  }
}

export function useSelection(value: Filters) {
  const folders = selectedFolders(value)
  const { fileId } = value
  const selection = useQuery({
    queryKey: ['search-selection', folders, fileId],
    queryFn: ({ signal }) =>
      request<SearchSuggestion[]>('/api/search/selection?' + queryString({ folders, fileId }), signal),
    enabled: !!folders.length || !!fileId,
    staleTime: 30_000,
  })
  const items = Array.isArray(selection.data) ? selection.data : []
  const fallback = selection.isLoading ? t('browse:filterForm.loadingSelection') : t('browse:filterForm.unavailable')
  const file = items.find(item => item.kind === 'file')
  return {
    folders,
    folderLabel: (id: number) => items.find(item => item.kind === 'folder' && item.id === id)?.label ?? fallback,
    fileLabel: file?.label ?? fallback,
    // Keep the library separator intact for files directly under the root.
    filePath:
      file?.detail && !file.detail.endsWith(file.label)
        ? file.detail.slice(0, file.detail.lastIndexOf('/') + 1) + file.label
        : (file?.detail ?? file?.label ?? fallback),
  }
}
