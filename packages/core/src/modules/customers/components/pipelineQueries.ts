import { useCallback } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'

type MetadataOptions = {
  errorMessage?: string
  headers?: Record<string, string>
}

async function readMetadata<T>(url: string, { errorMessage, headers }: MetadataOptions): Promise<T[]> {
  // The board surfaces a localized failure. Optional consumers retain their own fallback
  // and redirect policies. Never cache a denied or failed read as an empty dictionary.
  if (errorMessage) {
    const payload = await readApiResultOrThrow<{ items: T[] }>(url, undefined, { errorMessage })
    return payload?.items ?? []
  }
  const call = headers
    ? await apiCall<{ items?: T[] }>(url, { headers })
    : await apiCall<{ items?: T[] }>(url)
  if (!call.ok) throw Object.assign(new Error('[internal] Failed to load pipeline metadata.'), { status: call.status })
  return Array.isArray(call.result?.items) ? call.result.items : []
}

export function pipelinesQueryOptions<T>(scopeVersion: number, options: MetadataOptions = {}) {
  return {
    queryKey: ['customers', 'pipelines', `scope:${scopeVersion}`] as const,
    staleTime: 60_000,
    ...(options.errorMessage ? {} : { retry: false }),
    queryFn: () => readMetadata<T>('/api/customers/pipelines', options),
  }
}

export function pipelineStagesQueryOptions<T>(scopeVersion: number, pipelineId: string | null, options: MetadataOptions = {}) {
  const url = '/api/customers/pipeline-stages'
  return {
    queryKey: ['customers', 'pipeline-stages', `scope:${scopeVersion}`, pipelineId ? `pipeline:${pipelineId}` : 'all'] as const,
    staleTime: 30_000,
    ...(options.errorMessage ? {} : { retry: false }),
    queryFn: () => readMetadata<T>(pipelineId ? `${url}?pipelineId=${encodeURIComponent(pipelineId)}` : url, options),
  }
}

export function useInvalidatePipelineMetadata() {
  const scope = useOrganizationScopeVersion()
  const client = useQueryClient()
  return useCallback((kind: 'pipelines' | 'stages') => {
    if (kind === 'pipelines') void client.invalidateQueries({ queryKey: pipelinesQueryOptions(scope).queryKey })
    void client.invalidateQueries({ queryKey: ['customers', 'pipeline-stages', `scope:${scope}`] })
  }, [client, scope])
}
