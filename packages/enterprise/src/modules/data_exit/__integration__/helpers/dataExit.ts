import { expect, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createDictionaryFixture } from '@open-mercato/core/helpers/integration/dictionariesFixtures'

export type RunSummary = { id: string; status: string; resumable: boolean; totals: { records: number; parts: number } }
export type RunDetail = { run: RunSummary; items: Array<{ moduleId: string; status: string }>; parts: Array<{ seq: number; available: boolean }> }

const TERMINAL = new Set(['completed', 'incomplete', 'failed', 'cancelled', 'expired'])

export async function firstOrganization(request: APIRequestContext, token: string): Promise<{ id: string; tenantId: string | null }> {
  const response = await apiRequest(request, 'GET', '/api/directory/organizations?page=1&pageSize=1', { token })
  expect(response.ok()).toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<{ id?: string; tenantId?: string | null }> }>(response)
  const organization = (body?.items ?? []).find((item) => typeof item.id === 'string')
  expect(organization?.id, 'an organization must exist').toBeTruthy()
  return { id: organization!.id as string, tenantId: organization?.tenantId ?? null }
}

export async function createRun(request: APIRequestContext, token: string, data: Record<string, unknown>) {
  const response = await apiRequest(request, 'POST', '/api/data_exit/runs', { token, data })
  return { status: response.status(), body: await readJsonSafe<{ runId?: string; status?: string; code?: string }>(response) }
}

export async function getRunDetail(request: APIRequestContext, token: string, runId: string) {
  const response = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}`, { token })
  return { status: response.status(), body: await readJsonSafe<RunDetail>(response) }
}

export async function runAction(request: APIRequestContext, token: string, runId: string, action: 'cancel' | 'resume') {
  const response = await apiRequest(request, 'POST', `/api/data_exit/runs/${runId}/${action}`, { token, data: {} })
  return { status: response.status(), body: await readJsonSafe<{ status?: string; code?: string }>(response) }
}

export async function waitForTerminal(request: APIRequestContext, token: string, runId: string, timeoutMs = 120_000): Promise<RunDetail> {
  let detail: RunDetail | null = null
  await expect
    .poll(
      async () => {
        detail = (await getRunDetail(request, token, runId)).body
        return detail?.run.status ?? 'missing'
      },
      { timeout: timeoutMs, intervals: [1000, 2000, 3000] },
    )
    .toMatch(/^(completed|incomplete|failed|cancelled|expired)$/)
  return detail as unknown as RunDetail
}

export async function cancelIfActive(request: APIRequestContext, token: string, runId: string | null): Promise<void> {
  if (!runId) return
  const detail = await getRunDetail(request, token, runId)
  const status = detail.body?.run.status
  if (status && !TERMINAL.has(status)) await runAction(request, token, runId, 'cancel')
}

export async function setRoleFeatures(request: APIRequestContext, token: string, roleId: string, features: string[]) {
  const response = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
    token,
    data: { roleId, isSuperAdmin: false, features, organizations: null },
  })
  expect(response.ok()).toBeTruthy()
}

export function futureIso(days = 30): string {
  return new Date(Date.now() + days * 86_400_000).toISOString()
}

export function tokenOrganizationId(token: string): string {
  const { organizationId } = getTokenContext(token)
  expect(organizationId, 'the token must carry an organization').toBeTruthy()
  return organizationId
}

export async function createDictionary(request: APIRequestContext, token: string, label: string): Promise<string> {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`
  return createDictionaryFixture(request, token, { key: `qa_data_exit_${suffix}`, name: `QA ${label} ${suffix}` })
}

export async function deleteDictionary(request: APIRequestContext, token: string, id: string | null): Promise<void> {
  if (!id) return
  await apiRequest(request, 'DELETE', `/api/dictionaries/${id}`, { token })
}
