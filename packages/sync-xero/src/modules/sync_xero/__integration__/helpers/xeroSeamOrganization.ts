import { expect, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createOrganizationInDb,
  deleteIntegrationCredentialsInDb,
  deleteOrganizationInDb,
  deleteUserAclInDb,
  withClient,
} from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { isXeroTestFakesAvailable, resetXeroFakes, startXeroFakes, type XeroFakesStarted } from './xeroTestFakes'

const SEAM_USER_PASSWORD = 'StrongSecret123!'
const XERO_COMPANY_FIELDS_ENTITY_ID = 'customers:customer_company_profile'
const XERO_COMPANY_FIELD_KEYS = ['xero_contact_id', 'xero_merged_into']

export const XERO_SEAM_ORGANIZATION_FEATURES = ['integrations.view', 'integrations.manage', 'integrations.credentials.manage']

export type XeroSeamOrganization = {
  organizationId: string
  tenantId: string
  email: string
  roleId: string | null
  userId: string | null
  token: string | null
  seamStarted: boolean
}

/**
 * Creates a throwaway organization in the admin's tenant and a user whose home organization it
 * is, so a spec can write Xero credentials without touching an organization it did not create.
 * Returns `null`, after a read-only probe and before creating anything, when
 * OM_ENABLE_TEST_OAUTH_GRANTS is off in the app under test; `test.skip` the spec on `null`.
 */
export async function openXeroSeamOrganization(
  request: APIRequestContext,
  adminToken: string,
  label: string,
  extraFeatures: string[] = [],
): Promise<(XeroSeamOrganization & { token: string }) | null> {
  if (!(await isXeroTestFakesAvailable(request, adminToken))) return null
  const { tenantId } = getTokenScope(adminToken)
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const email = `${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${stamp}@example.com`
  const organization: XeroSeamOrganization = {
    organizationId: await createOrganizationInDb({ name: `${label} ${stamp}`, tenantId }),
    tenantId,
    email,
    roleId: null,
    userId: null,
    token: null,
    seamStarted: false,
  }
  try {
    organization.roleId = await createRoleFixture(request, adminToken, { name: `${label} ${stamp}` })
    organization.userId = await createUserFixture(request, adminToken, {
      email,
      password: SEAM_USER_PASSWORD,
      organizationId: organization.organizationId,
      roles: [organization.roleId],
    })
    await setUserAclVisibility(request, adminToken, {
      userId: organization.userId,
      features: [...XERO_SEAM_ORGANIZATION_FEATURES, ...extraFeatures],
      organizations: [organization.organizationId],
    })
    const token = await getAuthToken(request, email, SEAM_USER_PASSWORD)
    organization.token = token
    return { ...organization, token }
  } catch (error) {
    try {
      await closeXeroSeamOrganization(request, adminToken, organization)
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `[internal] ${label}: setup failed and its cleanup failed too`)
    }
    throw error
  }
}

/**
 * Runs every cleanup step even when an earlier one fails, then throws one `AggregateError` naming
 * each failure, so a teardown never hides a failed step.
 */
export async function runCleanupSteps(label: string, steps: Array<() => Promise<unknown>>): Promise<void> {
  const failures: unknown[] = []
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `[internal] ${label}: ${failures.length} of ${steps.length} cleanup steps failed`)
  }
}

/**
 * Starts the seam for the organization and records it, so {@link closeXeroSeamOrganization} then
 * requires the reset to succeed instead of accepting a 409.
 */
export async function startXeroSeam(
  request: APIRequestContext,
  organization: XeroSeamOrganization & { token: string },
): Promise<XeroFakesStarted> {
  const started = await startXeroFakes(request, organization.token)
  organization.seamStarted = true
  return started
}

/** Resets a started seam before teardown; throws unless the reset answers 200. */
export async function resetXeroSeam(
  request: APIRequestContext,
  organization: XeroSeamOrganization & { token: string },
): Promise<void> {
  await resetXeroFakes(request, organization.token, { requireReset: true })
  organization.seamStarted = false
}

/** Signs the page in as a user and selects the given organization, so the backend renders it. */
export async function signInToOrganization(
  page: Page,
  credentials: { email: string; password: string },
  scope: { tenantId: string; organizationId: string },
): Promise<void> {
  const response = await page.request.post('/api/auth/login', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    data: new URLSearchParams(credentials).toString(),
  })
  expect(response.ok(), `login answered ${response.status()}`).toBeTruthy()
  const url = process.env.BASE_URL || 'http://localhost:3000'
  await page.context().addCookies([
    { name: 'om_selected_tenant', value: scope.tenantId, url, sameSite: 'Lax' },
    { name: 'om_selected_org', value: scope.organizationId, url, sameSite: 'Lax' },
  ])
}

/** Signs the page in as the organization's user, whose home organization is the throwaway one. */
export async function signInToXeroSeamOrganization(page: Page, organization: XeroSeamOrganization): Promise<void> {
  await signInToOrganization(page, { email: organization.email, password: SEAM_USER_PASSWORD }, organization)
}

/**
 * Deletes one record through its CRUD route and throws unless the route answers 2xx or 404, unlike
 * the core's `delete…IfExists` helpers, which ignore every failure. Does nothing for a `null` id.
 */
export async function deleteByIdOrThrow(
  request: APIRequestContext,
  token: string | null,
  path: string,
  id: string | null,
): Promise<void> {
  if (!token || !id) return
  const response = await apiRequest(request, 'DELETE', `${path}?id=${encodeURIComponent(id)}`, { token })
  if (response.ok() || response.status() === 404) return
  throw new Error(`[internal] DELETE ${path} answered ${response.status()}`)
}

/** Hard-deletes the ACL rows of a role the spec created; the role route only soft-deletes the role. */
export async function deleteRoleAclInDb(roleId: string | null): Promise<void> {
  if (!roleId) return
  await withClient(async (client) => {
    await client.query('delete from role_acls where role_id = $1', [roleId])
  })
}

const XERO_ORGANIZATION_ROW_TABLES = [
  'integration_states',
  'integration_logs',
  'sync_external_id_mappings',
  'sync_schedules',
  'sync_cursors',
  'sync_runs',
] as const

async function deleteXeroOrganizationRowsInDb(organizationId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      'delete from scheduled_jobs where id in (select scheduled_job_id from sync_schedules where organization_id = $1 and integration_id = $2)',
      [organizationId, 'sync_xero'],
    )
    for (const table of XERO_ORGANIZATION_ROW_TABLES) {
      await client.query(`delete from ${table} where organization_id = $1 and integration_id = $2`, [organizationId, 'sync_xero'])
    }
  })
}

async function deleteXeroFieldDefinitionsInDb(organizationId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      'delete from custom_field_defs where organization_id = $1 and entity_id = $2 and key = any($3)',
      [organizationId, XERO_COMPANY_FIELDS_ENTITY_ID, XERO_COMPANY_FIELD_KEYS],
    )
  })
}

/**
 * Cleans up what {@link openXeroSeamOrganization}, the seam and the specs created: resets the
 * seam's rows (and fails on a refused reset once {@link startXeroSeam} started the seam), deletes
 * the user and the role through their routes (soft deletes), and hard-deletes the role's ACL rows,
 * the organization's `sync_xero` scheduler jobs, integration state, logs, mappings, schedules,
 * cursors and runs, the two Xero Company field definitions, the credential rows and the throwaway
 * organization. Every step runs even when an earlier one fails; unexpected failures are thrown
 * together afterwards. Does nothing for `null`.
 */
export async function closeXeroSeamOrganization(
  request: APIRequestContext,
  adminToken: string,
  organization: XeroSeamOrganization | null,
): Promise<void> {
  if (!organization) return
  const { token, userId, roleId, organizationId } = organization
  await runCleanupSteps(`closing Xero seam organization ${organizationId}`, [
    async () => { if (token) await resetXeroFakes(request, token, { requireReset: organization.seamStarted }) },
    () => deleteByIdOrThrow(request, adminToken, '/api/auth/users', userId),
    async () => { if (userId) await deleteUserAclInDb(userId) },
    () => deleteByIdOrThrow(request, adminToken, '/api/auth/roles', roleId),
    () => deleteRoleAclInDb(roleId),
    () => deleteXeroOrganizationRowsInDb(organizationId),
    () => deleteXeroFieldDefinitionsInDb(organizationId),
    () => deleteIntegrationCredentialsInDb(organizationId),
    () => deleteOrganizationInDb(organizationId),
  ])
}
