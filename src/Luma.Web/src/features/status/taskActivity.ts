import type { components } from '../../lib/api/generated'
import { request } from '../browse/api'

export type Task = components['schemas']['BackgroundTask']

export const isTaskRunning = (task: Task) =>
  ['queued', 'running', 'reserved', 'deleting', 'published', 'finalizing'].includes(task.state)

// One bounded request regardless of which view observes the shared task query.
// A proxy timeout must not leave the last known running state spinning indefinitely.
export function fetchBackgroundTasks(signal: AbortSignal) {
  return request<Task[]>('/api/tasks', AbortSignal.any([signal, AbortSignal.timeout(15000)]))
}
