import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { apiCallOrThrow, type ApiCallOrThrowOptions, type ApiCallResult } from './apiCall'
import { buildOptimisticLockHeader } from './optimisticLock'

type CallOptions<Result> = Omit<ApiCallOrThrowOptions<Result>, 'inheritScopedHeaders'>

export type CrudFormBoundMutation = Readonly<{
  request<Result = Record<string, unknown>>(
    endpoint: string, init?: RequestInit, options?: CallOptions<Result>,
  ): Promise<ApiCallResult<Result>>
  write<Result = Record<string, unknown>>(
    endpoint: string, body?: unknown, init?: Omit<RequestInit, 'body'>, options?: CallOptions<Result>,
  ): Promise<ApiCallResult<Result>>
}>

export function createCrudFormBoundMutation(
  prepareRequest: (endpoint: string, init?: RequestInit) => RequestInit,
): CrudFormBoundMutation {
  const request: CrudFormBoundMutation['request'] = async (endpoint, init, options) =>
    apiCallOrThrow(endpoint, prepareRequest(endpoint, init), { ...options, inheritScopedHeaders: false })
  const write: CrudFormBoundMutation['write'] = async (endpoint, body, init, options) => {
    const headers = new Headers(init?.headers)
    if (body !== undefined) headers.set('content-type', 'application/json')
    return request(endpoint, { ...init, headers, body: body === undefined ? undefined : JSON.stringify(body) }, options)
  }
  return Object.freeze({ request, write })
}

const writeMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export function bindCrudFormMutation(headers: HeadersInit, updatedAt: string | null | undefined): CrudFormBoundMutation {
  const defaults = new Headers(headers)
  for (const [name, value] of Object.entries(buildOptimisticLockHeader(updatedAt))) defaults.set(name, value)

  return createCrudFormBoundMutation((endpoint, init) => {
    const method = init?.method?.toUpperCase()
    if (!endpoint.startsWith('/api/') || !method || !writeMethods.has(method)) {
      throw new Error('[internal] Bound CrudForm mutations require a relative API endpoint and a write method')
    }
    const requestHeaders = new Headers(init?.headers)
    for (const [name, value] of defaults) requestHeaders.set(name, value)
    return { ...init, method, headers: requestHeaders, mode: 'same-origin', redirect: 'error' }
  })
}

export function createCrudFormSubmitMutations(
  headers: HeadersInit | undefined,
  updatedAt: string | null | undefined,
) {
  const childHeaders = new Headers(headers)
  childHeaders.delete(OPTIMISTIC_LOCK_HEADER_NAME)
  return {
    mutation: bindCrudFormMutation(headers ?? {}, updatedAt),
    mutationFor: (childUpdatedAt: string | null | undefined) => bindCrudFormMutation(childHeaders, childUpdatedAt),
  }
}
