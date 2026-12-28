import { apiMessage, t } from '../i18n'
import type { components, paths } from './generated'

export type StatusResponse = paths['/api/status']['get']['responses'][200]['content']['application/json']
type ApiProblem = components['schemas']['ApiProblem']

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly problem?: ApiProblem,
  ) {
    super(problem?.title ? apiMessage(problem.title) : t('app:client.unableToReachLumaPleaseTryAgain'))
  }
}

export async function getStatus(signal?: AbortSignal): Promise<StatusResponse> {
  const response = await fetch('/api/status', { signal, headers: { Accept: 'application/json' } })
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event('luma-session-expired'))
    const problem = response.headers.get('content-type')?.includes('application/problem+json')
      ? ((await response.json()) as ApiProblem)
      : undefined
    throw new ApiError(response.status, problem)
  }
  return response.json() as Promise<StatusResponse>
}
