import type { APIRequestContext, APIResponse } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export type StartedConversation = { id: string; status: string; runId: string; inviteeKind: string; linkToken?: string }

function resolveUrl(path: string): string {
  const base = process.env.BASE_URL?.trim()
  return base ? `${base}${path}` : path
}

/** A request with no OM session, as a link invitee or ElevenLabs itself makes it. */
export async function anonymousPost(
  request: APIRequestContext,
  path: string,
  options: { data?: unknown; headers?: Record<string, string> } = {},
): Promise<APIResponse> {
  return request.fetch(resolveUrl(path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
    data: options.data ?? {},
  })
}

export async function createBinding(
  request: APIRequestContext,
  token: string,
  data: { key: string; remoteAgentId: string; allowedTools?: string[]; ringTimeoutSeconds?: number; maxDurationSeconds?: number },
): Promise<{ id: string; toolEndpointPath: string | null }> {
  const created = await apiRequest(request, 'POST', '/api/elevenlabs/bindings', {
    token,
    data: { name: `QA ${data.key}`, maxDurationSeconds: 30, ringTimeoutSeconds: 10, ...data },
  })
  if (created.status() !== 201) throw new Error(`[internal] creating the binding failed: ${created.status()} ${await created.text()}`)
  const id = (await readJsonSafe<{ id?: string }>(created))?.id
  if (!id) throw new Error('[internal] binding id missing')
  const listed = await apiRequest(request, 'GET', `/api/elevenlabs/bindings?id=${id}`, { token })
  const item = (await readJsonSafe<{ items?: Array<{ toolEndpointPath?: string }> }>(listed))?.items?.[0]
  return { id, toolEndpointPath: item?.toolEndpointPath ?? null }
}

export async function startConversation(
  request: APIRequestContext,
  token: string,
  data: Record<string, unknown>,
): Promise<{ response: APIResponse; body: StartedConversation | null }> {
  const response = await apiRequest(request, 'POST', '/api/elevenlabs/conversations/start', { token, data })
  const body = response.status() === 201 ? await readJsonSafe<StartedConversation>(response) : null
  return { response, body }
}

export async function deleteBinding(request: APIRequestContext, token: string, id: string | null): Promise<void> {
  if (!id) return
  await apiRequest(request, 'DELETE', `/api/elevenlabs/bindings?id=${id}`, { token }).catch(() => undefined)
}
