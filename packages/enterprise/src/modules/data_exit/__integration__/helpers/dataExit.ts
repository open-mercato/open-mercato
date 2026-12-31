import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createModuleQueue } from '@open-mercato/queue'
import { expect, type APIRequestContext, type APIResponse, type TestInfo } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteGeneralEntityIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  apiRequestWithSelectedOrg, createOrganizationFixture, createRoleFixture, createUserFixture,
  deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { readRequestCost, RequestCostUnavailableError } from '@open-mercato/core/helpers/integration/requestBudget'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { readZip } from '../../__tests__/helpers/zip-reader'

export type RunSummary = { id: string; status: string; resumable: boolean; totals: { records: number; parts: number } }
export type RunDetail = { run: RunSummary; items: Array<{ moduleId: string; status: string }>; parts: Array<{ seq: number; available: boolean }> }

const TERMINAL = new Set(['completed', 'incomplete', 'failed', 'cancelled', 'expired', 'refused'])
export const DEFAULT_PLAIN_ARCHIVE_PASSWORD = 'QaPlainArchivePassword123!'
const runArchivePasswords = new Map<string, string>()

export function getRunArchivePassword(runId: string): string | undefined {
  return runArchivePasswords.get(runId)
}

export async function createExportOrganization(request: APIRequestContext, token: string) {
  const { tenantId } = getTokenContext(token)
  const name = `QA Data Exit ${randomUUID()}`
  const id = await createOrganizationFixture(request, token, { name, tenantId })
  return { id, name, tenantId, remove: () => deleteOrganizationIfExists(request, token, id) }
}

export async function createIsolatedErasureOrganization(
  request: APIRequestContext,
  superToken: string,
  cleanup: Array<() => Promise<unknown>>,
) {
  const name = `QA Data Exit Erasure ${randomUUID()}`
  const createdTenant = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: superToken,
    data: { name },
  })
  expect(createdTenant.status()).toBe(201)
  const tenantId = expectId((await readJsonSafe<{ id?: string }>(createdTenant))?.id, 'Expected a tenant ID')
  cleanup.unshift(() => deleteGeneralEntityIfExists(request, superToken, '/api/directory/tenants', tenantId))
  const id = await createOrganizationFixture(request, superToken, { name, tenantId })
  cleanup.unshift(() => deleteOrganizationIfExists(request, superToken, id))
  return { id, tenantId }
}

export async function createScopedUser(
  request: APIRequestContext,
  superToken: string,
  organization: { id: string; tenantId: string },
  features: string[],
  cleanup: Array<() => Promise<unknown>>,
  additionalRoles: string[] = [],
): Promise<string> {
  const roleName = `qa-data-exit-${randomUUID()}`
  const email = `${roleName}@example.com`
  const password = `Aa123!${randomUUID()}`
  const roleId = await createRoleFixture(request, superToken, { name: roleName, tenantId: organization.tenantId })
  cleanup.unshift(() => deleteRoleIfExists(request, superToken, roleId))
  await setRoleAclFeatures(request, superToken, { roleId, features, organizations: [organization.id] })
  const userId = await createUserFixture(request, superToken, {
    email, password, organizationId: organization.id, roles: [roleId, ...additionalRoles],
  })
  cleanup.unshift(() => deleteUserIfExists(request, superToken, userId))
  return getAuthToken(request, email, password)
}

export async function requireTwoPersonErasureApproval(
  tenantId: string,
  cleanup: Array<() => Promise<unknown>>,
): Promise<void> {
  const policyId = randomUUID()
  await withClient((client) =>
    client.query(
      `insert into module_configs (id, module_id, name, value_json, tenant_id, created_at, updated_at)
       values ($1, 'data_exit', 'requireTwoPersonErasureApproval', 'true'::jsonb, $2, now(), now())`,
      [policyId, tenantId],
    ),
  )
  cleanup.unshift(() =>
    withClient((client) => client.query('delete from module_configs where id = $1', [policyId])),
  )
}

export async function createRun(request: APIRequestContext, token: string, data: Record<string, unknown>) {
  const isPlainScopeRun = data.kind !== 'subject' && (data.mode === 'plain' || data.profile === 'gdpr_return')
  const effectiveData =
    isPlainScopeRun && !Object.prototype.hasOwnProperty.call(data, 'archivePassword')
      ? { ...data, archivePassword: DEFAULT_PLAIN_ARCHIVE_PASSWORD }
      : data
  const response = await apiRequest(request, 'POST', '/api/data_exit/runs', { token, data: effectiveData })
  const body = await readJsonSafe<{ runId?: string; status?: string; code?: string }>(response)
  if (body?.runId && typeof effectiveData.archivePassword === 'string' && effectiveData.archivePassword.length > 0) {
    runArchivePasswords.set(body.runId, effectiveData.archivePassword)
  }
  return { status: response.status(), response, body }
}

export async function getRunDetail(request: APIRequestContext, token: string, runId: string) {
  const response = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}`, { token })
  return { status: response.status(), response, body: await readJsonSafe<RunDetail>(response) }
}

export async function runAction(request: APIRequestContext, token: string, runId: string, action: 'cancel' | 'resume') {
  const response = await apiRequest(request, 'POST', `/api/data_exit/runs/${runId}/${action}`, { token, data: {} })
  return { status: response.status(), response, body: await readJsonSafe<{ status?: string; code?: string }>(response) }
}

export async function waitForTerminal(request: APIRequestContext, token: string, runId: string): Promise<RunDetail> {
  let detail: RunDetail | null = null
  await expect
    .poll(
      async () => {
        detail = (await getRunDetail(request, token, runId)).body
        return detail?.run.status ?? 'missing'
      },
      { intervals: [100, 250, 500] },
    )
    .toMatch(/^(completed|incomplete|failed|cancelled|expired|refused)$/)
  return detail as unknown as RunDetail
}

export async function cancelIfActive(request: APIRequestContext, token: string, runId: string | null): Promise<void> {
  if (!runId) return
  const detail = await getRunDetail(request, token, runId)
  const status = detail.body?.run.status
  if (status && !TERMINAL.has(status)) await runAction(request, token, runId, 'cancel')
}

export function futureIso(days = 30): string {
  return new Date(Date.now() + days * 86_400_000).toISOString()
}

export async function cleanupRun(request: APIRequestContext, token: string, runId: string | null): Promise<void> {
  if (!runId) return
  await cancelIfActive(request, token, runId)
  await waitForTerminal(request, token, runId)
  expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
  const hasParts = await withClient(async (client) => {
    await client.query('update data_exit_runs set retention_expires_at = now() where id = $1', [runId])
    const parts = await client.query('select 1 from data_exit_parts where run_id = $1 and deleted_at is null', [runId])
    return (parts.rowCount ?? 0) > 0
  })
  if (hasParts) {
    const queue = createModuleQueue('data-exit-expire')
    try {
      await queue.enqueue({}, { jobType: 'data_exit.expire' })
      await drainIntegrationQueue('data-exit-expire')
    } finally {
      await queue.close()
    }
    expect((await getRunDetail(request, token, runId)).body?.run.status).toBe('expired')
  }
  await withClient(async (client) => {
    await client.query('delete from data_exit_part_files where run_id = $1', [runId])
    await client.query('delete from data_exit_parts where run_id = $1', [runId])
    await client.query('delete from data_exit_run_items where run_id = $1', [runId])
    const removed = await client.query<{ progress_job_id: string | null }>(
      'delete from data_exit_runs where id = $1 returning progress_job_id', [runId],
    )
    const progressJobId = removed.rows[0]?.progress_job_id
    if (progressJobId) await client.query('delete from progress_jobs where id = $1', [progressJobId])
  })
}

export async function createDictionary(request: APIRequestContext, token: string, organizationId: string): Promise<string> {
  const suffix = randomUUID().replaceAll('-', '')
  const response = await apiRequestWithSelectedOrg(request, 'POST', '/api/dictionaries', {
    token,
    selectedOrgId: organizationId,
    data: { key: `qa_data_exit_${suffix}`, name: `QA Data Exit ${suffix}` },
  })
  expect(response.status()).toBe(201)
  const body = await readJsonSafe<{ id: string }>(response)
  expect(body?.id).toBeTruthy()
  return body!.id
}

export async function deleteDictionary(request: APIRequestContext, token: string, organizationId: string, id: string | null): Promise<void> {
  if (!id) return
  const response = await apiRequestWithSelectedOrg(request, 'DELETE', `/api/dictionaries/${id}`, { token, selectedOrgId: organizationId })
  expect(response.ok()).toBeTruthy()
}

export async function removeFixtures(cleanup: Array<() => Promise<unknown>>): Promise<void> {
  const failures: unknown[] = []
  for (const remove of cleanup) {
    try {
      await remove()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Data exit fixture cleanup failed')
}

export async function readRunArchive(
  request: APIRequestContext,
  token: string,
  runId: string,
  options?: { password?: string },
): Promise<Map<string, Buffer>> {
  await drainIntegrationQueue('data-exit-run')
  const detail = await waitForTerminal(request, token, runId)
  expect(detail.run.status).toBe('completed')
  expect(detail.parts.length).toBeGreaterThan(0)
  expect(JSON.stringify(detail)).not.toContain('storageKey')
  const archiveDirectory = await mkdtemp(join(tmpdir(), 'qa-data-exit-'))
  const archivePassword = options?.password ?? runArchivePasswords.get(runId)
  try {
    const entries = new Map<string, Buffer>()
    for (const part of detail.parts) {
      const download = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/parts/${part.seq}`, { token })
      expect(download.status()).toBe(200)
      expect(download.headers()['content-type']).toContain('application/zip')
      const file = join(archiveDirectory, `${part.seq}.zip`)
      await writeFile(file, await download.body())
      for (const entry of readZip(file, archivePassword ? { password: archivePassword } : undefined)) {
        if (entry.name === 'README.txt') continue
        expect(entries.has(entry.name)).toBe(false)
        entries.set(entry.name, entry.data)
      }
    }
    return entries
  } finally {
    await rm(archiveDirectory, { recursive: true, force: true })
  }
}

export async function attachRequestCost(testInfo: TestInfo, response: APIResponse, label: string) {
  const cost = readRequestCost(response)
  if (!cost && parseBooleanToken(process.env.OM_INTEGRATION_TEST) === true) throw new RequestCostUnavailableError(label)
  if (cost) await testInfo.attach(`data-exit-${label}-request-cost`, {
    body: JSON.stringify(cost),
    contentType: 'application/json',
  })
  return cost
}

export function readArchiveRows(entries: Map<string, Buffer>, moduleId: string): Array<Record<string, unknown>> {
  return [...entries]
    .filter(([name]) => name.startsWith(`modules/${moduleId}/`) && name.endsWith('.jsonl'))
    .flatMap(([, data]) => data.toString('utf8').trim().split('\n'))
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}
