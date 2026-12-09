import { randomUUID } from 'node:crypto'
import { expect, type APIRequestContext, type APIResponse, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture } from '@open-mercato/core/helpers/integration/authFixtures'
import { customerTestPassword } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import {
  createOrganizationInDb,
  deleteIntegrationCredentialsInDb,
  deleteOrganizationInDb,
  deleteUserAclInDb,
  setUserAclInDb,
  withClient,
} from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'

export const MS365_INTEGRATION_ID = 'channel_ms365'
export const CONTACTS_IMPORT_QUEUE = 'channel-ms365-contacts-import'
export const CONTACTS_PATH = '/api/channel_ms365/contacts'
export const CONTACTS_STATUS_PATH = '/api/channel_ms365/contacts/status'
export const CONTACTS_IMPORTS_PATH = '/api/channel_ms365/contacts/imports'
export const CONTACTS_TEST_SEED_PATH = '/api/channel_ms365/test-seed'
export const CONTACTS_IMPORT_PAGE_PATH = '/backend/channel_ms365/contacts-import'
export const HUB_TEST_SEED_PATH = '/api/communication_channels/test-seed'
export const PROGRESS_ACTIVE_PATH = '/api/progress/active'
export const MAX_ITEMS_PER_IMPORT = 500
export const RUNNING_ABANDON_SECONDS = 300
export const QUEUED_ABANDON_SECONDS = 24 * 60 * 60
export const LEASE_TAKEOVER_SECONDS = 45
export const STALE_SWEEP_ERROR_PREFIX = 'Job stale:'
export const CONTACT_IMPORT_ENCRYPTION_ENTITY_ID = 'channel_ms365:ms365_contact_import'
export const CONTACT_IMPORT_ENCRYPTED_FIELD = 'request_items'
export const SEED_SCOPES_WITHOUT_CONTACTS = [
  'offline_access',
  'openid',
  'profile',
  'email',
  'User.Read',
  'Mail.ReadWrite',
  'Mail.Send',
]
export const TEST_SEAM_DISABLED_REASON =
  'the contacts test seam answers 404: start the app with OM_ENABLE_TEST_CHANNEL_SEEDING=true (set by the ephemeral runner and CI); with AUTO_SPAWN_WORKERS=false the Playwright process needs it too'

export const IMPORTER_FEATURES = [
  'channel_ms365.contacts.import',
  'customers.people.view',
  'customers.people.manage',
  'customers.companies.view',
  'customers.companies.manage',
  'progress.view',
]
export const MANAGER_FEATURES = [
  'integrations.view',
  'integrations.credentials.manage',
  'customers.settings.manage',
  'customers.people.view',
  'customers.people.manage',
  'customers.companies.view',
  'customers.companies.manage',
]

export type ImportStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
export const TERMINAL_IMPORT_STATUSES: ImportStatus[] = ['completed', 'failed', 'cancelled']

export type GraphContactInput = {
  id: string
  displayName?: string
  givenName?: string
  surname?: string
  emailAddresses?: Array<{ address: string; name?: string }>
  companyName?: string
  jobTitle?: string
  department?: string
  mobilePhone?: string
  businessPhones?: string[]
}

export type CompanySuggestion =
  | { type: 'existing'; domain: string; companies: Array<{ entityId: string; displayName: string }> }
  | { type: 'new'; domain: string; suggestedName: string }
  | { type: 'none'; reason: string }

export type ContactItem = {
  contactId: string
  displayName: string | null
  givenName: string | null
  surname: string | null
  emails: string[]
  state: 'new' | 'existing' | 'imported'
  needsName: boolean
  existingPeople: Array<{ entityId: string; displayName: string; email: string }>
  importedPersonEntityId: string | null
  pendingLink: boolean
  company: CompanySuggestion
}

export type ContactsPage = {
  items: ContactItem[]
  pageSize: number
  hasMore: boolean
  nextCursor: string | null
}

export type ImportCompanyDecision =
  | { action: 'link'; companyEntityId: string }
  | { action: 'create'; name: string; domain: string }
  | { action: 'none' }

export type ImportItemInput = {
  contactId: string
  company: ImportCompanyDecision
  nameOverride?: { firstName: string; lastName: string }
  confirmNoDuplicate?: boolean
}

export type ImportResultEntry = {
  index: number
  outcome: string
  personEntityId?: string
  companyEntityId?: string
  companyOutcome?: string
  code?: string
  notes?: string[]
}

export type ImportRecord = {
  id: string
  status: ImportStatus
  effectiveStatus: ImportStatus
  itemCount: number
  createdCount: number
  skippedCount: number
  failedCount: number
  errorCode: string | null
  effectiveErrorCode: string | null
  progressJobId: string | null
  createdAt: string | null
  updatedAt: string | null
  completedAt: string | null
  recheckAfterMs?: number
  results: ImportResultEntry[]
}

export type StatusGate = { code: string; organizationId?: string }

export type StatusBody = {
  channel: { id: string; email: string | null; status: string } | null
  contactsImportEnabled: boolean
  scopeGranted: boolean
  crmAvailable: boolean
  canViewCrm: boolean
  canImport: boolean
  canCreateCompanies: boolean
  canViewProgress: boolean
  canConfigure: boolean
  latestImport: { id: string; progressJobId: string | null; effectiveStatus: ImportStatus; updatedAt: string } | null
  gate: StatusGate | null
}

export type ErrorBody = {
  error?: string
  code?: string
  organizationId?: string | null
  fieldErrors?: Record<string, string>
}

export type ImportRow = {
  id: string
  user_id: string
  status: string
  error_code: string | null
  request_items: unknown
  result_items: unknown
  progress_job_id: string | null
  attempt_id: string | null
  cancel_requested_at: Date | null
  updated_at: Date
}

export type SandboxUser = {
  id: string
  email: string
  password: string
  token: string
  tenantId: string
  organizationId: string
}

type TrackedRecord = { id: string; organizationId: string }

export type ContactsImportSandbox = {
  request: APIRequestContext
  rootToken: string
  tenantId: string
  stamp: string
  organizationIds: string[]
  users: SandboxUser[]
  people: TrackedRecord[]
  companies: TrackedRecord[]
  cleanupTokens: Map<string, string>
}

export function integrationWorkersAreManaged(): boolean {
  return parseBooleanToken(process.env.AUTO_SPAWN_WORKERS)
    ?? parseBooleanToken(process.env.OM_AUTO_SPAWN_WORKERS)
    ?? true
}

export async function createContactsImportSandbox(
  request: APIRequestContext,
  label: string,
): Promise<ContactsImportSandbox> {
  const rootToken = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(await getAuthToken(request, 'admin'))
  const stamp = `${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${randomUUID().slice(0, 8)}`
  return {
    request,
    rootToken,
    tenantId,
    stamp,
    organizationIds: [],
    users: [],
    people: [],
    companies: [],
    cleanupTokens: new Map(),
  }
}

export function sandboxDomain(sandbox: ContactsImportSandbox, name: string): string {
  return `${name}-${sandbox.stamp}.test`
}

export async function createSandboxOrganization(sandbox: ContactsImportSandbox, name: string): Promise<string> {
  const organizationId = await createOrganizationInDb({ name: `${sandbox.stamp} ${name}`, tenantId: sandbox.tenantId })
  sandbox.organizationIds.push(organizationId)
  return organizationId
}

export async function createSandboxUser(
  sandbox: ContactsImportSandbox,
  input: { label: string; organizationId: string; features: string[]; organizations?: string[] },
): Promise<SandboxUser> {
  const email = `${sandbox.stamp}-${input.label}@example.com`.toLowerCase()
  const password = customerTestPassword()
  const id = await createUserFixture(sandbox.request, sandbox.rootToken, {
    email,
    password,
    organizationId: input.organizationId,
    roles: [],
  })
  const partial = { id, email, password, token: '', tenantId: sandbox.tenantId, organizationId: input.organizationId }
  sandbox.users.push(partial)
  await setUserAclInDb({
    userId: id,
    tenantId: sandbox.tenantId,
    organizations: input.organizations ?? [input.organizationId],
    features: input.features,
  })
  partial.token = await getAuthToken(sandbox.request, email, password)
  const canCleanUpCrm = input.features.includes('customers.people.manage') && input.features.includes('customers.companies.manage')
  if (canCleanUpCrm && !sandbox.cleanupTokens.has(input.organizationId)) {
    sandbox.cleanupTokens.set(input.organizationId, partial.token)
  }
  return partial
}

export function selectedOrgHeaders(user: SandboxUser, organizationId?: string): Record<string, string> {
  if (!organizationId) return {}
  return { Cookie: `om_selected_tenant=${user.tenantId}; om_selected_org=${organizationId}` }
}

export function callAs(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  method: string,
  path: string,
  options: { data?: unknown; organizationId?: string; headers?: Record<string, string> } = {},
): Promise<APIResponse> {
  return apiRequest(sandbox.request, method, path, {
    token: user.token,
    data: options.data,
    headers: { ...selectedOrgHeaders(user, options.organizationId), ...(options.headers ?? {}) },
  })
}

export async function isContactsTestSeamAvailable(sandbox: ContactsImportSandbox, user: SandboxUser): Promise<boolean> {
  const response = await callAs(sandbox, user, 'POST', CONTACTS_TEST_SEED_PATH, { data: { action: '__probe__' } })
  return response.status() !== 404
}

export type ConnectContactsChannelInput = {
  contacts: GraphContactInput[]
  scopes?: string[]
  organizationId?: string
  mailbox?: string
  testGraphStatus?: number
  testGraphDelayMs?: number
  status?: 'requires_reauth'
  withoutUserCredentials?: boolean
  withoutOrganization?: boolean
}

export function sandboxMailbox(sandbox: ContactsImportSandbox, user: SandboxUser, label = 'mailbox'): string {
  return `${label}-${user.email.replace(/@.*$/, '')}@mailbox-${sandbox.stamp}.test`
}

export async function connectContactsChannel(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  input: ConnectContactsChannelInput,
): Promise<string> {
  const response = await callAs(sandbox, user, 'POST', CONTACTS_TEST_SEED_PATH, {
    organizationId: input.organizationId,
    data: {
      action: 'connect-contacts-channel',
      email: input.mailbox ?? sandboxMailbox(sandbox, user),
      testContacts: input.contacts,
      ...(input.scopes ? { scopes: input.scopes } : {}),
      ...(input.testGraphStatus !== undefined ? { testGraphStatus: input.testGraphStatus } : {}),
      ...(input.testGraphDelayMs !== undefined ? { testGraphDelayMs: input.testGraphDelayMs } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.withoutUserCredentials ? { withoutUserCredentials: true } : {}),
      ...(input.withoutOrganization ? { withoutOrganization: true } : {}),
    },
  })
  expect(response.status(), `connect-contacts-channel: ${await response.text()}`).toBe(200)
  const body = await readJsonSafe<{ channelId?: string }>(response)
  expect(typeof body?.channelId).toBe('string')
  return body?.channelId as string
}

/** Runs the hub's real disconnect command on one of the user's channels (its credentials row stays behind). */
export async function disconnectChannel(sandbox: ContactsImportSandbox, user: SandboxUser, channelId: string): Promise<void> {
  const response = await callAs(sandbox, user, 'POST', HUB_TEST_SEED_PATH, {
    data: { action: 'disconnect-channel', channelId },
  })
  expect(response.status(), `disconnect-channel: ${await response.text()}`).toBe(200)
}

async function seedAction<T>(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  data: Record<string, unknown>,
  options: { organizationId?: string; expectStatus?: number } = {},
): Promise<T> {
  const response = await callAs(sandbox, user, 'POST', CONTACTS_TEST_SEED_PATH, { organizationId: options.organizationId, data })
  expect(response.status(), `${String(data.action)}: ${await response.text()}`).toBe(options.expectStatus ?? 200)
  return (await readJsonSafe<T>(response)) as T
}

/** Holds an import: a queued row and its pending ProgressJob exist, but no job is on the queue until `releaseImport`. */
export async function createQueuedImport(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  items: ImportItemInput[],
): Promise<{ importId: string; progressJobId: string }> {
  return seedAction(sandbox, user, { action: 'create-queued-import', items })
}

export async function releaseImport(sandbox: ContactsImportSandbox, user: SandboxUser, importId: string): Promise<void> {
  await seedAction(sandbox, user, { action: 'release-import', importId })
}

/** A held queued row becomes `running` under an attempt no worker holds, its keepalive `ageSeconds` old. */
export async function simulateDeadAttempt(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  importId: string,
  ageSeconds: number,
): Promise<void> {
  await seedAction(sandbox, user, { action: 'simulate-dead-attempt', importId, ageSeconds })
}

export async function staleSweepJob(sandbox: ContactsImportSandbox, user: SandboxUser, importId: string): Promise<void> {
  await seedAction(sandbox, user, { action: 'stale-sweep-job', importId })
}

export async function countContactLinks(sandbox: ContactsImportSandbox, user: SandboxUser, contactId: string): Promise<number> {
  const body = await seedAction<{ count?: number }>(sandbox, user, { action: 'count-links', contactId })
  return body.count ?? -1
}

export async function purgeImports(sandbox: ContactsImportSandbox, user: SandboxUser): Promise<void> {
  await seedAction(sandbox, user, { action: 'purge-imports' })
}

export async function readStatus(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  organizationId?: string,
): Promise<StatusBody> {
  const response = await callAs(sandbox, user, 'GET', CONTACTS_STATUS_PATH, { organizationId })
  expect(response.status(), `GET contacts/status: ${await response.text()}`).toBe(200)
  return (await readJsonSafe<StatusBody>(response)) as StatusBody
}

export async function backdateImport(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  input: { importId: string; ageSeconds: number; running?: boolean; organizationId?: string },
): Promise<APIResponse> {
  return callAs(sandbox, user, 'POST', CONTACTS_TEST_SEED_PATH, {
    organizationId: input.organizationId,
    data: {
      action: 'backdate-import',
      importId: input.importId,
      ageSeconds: input.ageSeconds,
      ...(input.running ? { status: 'running' } : {}),
    },
  })
}

export async function setContactsImportEnabled(
  sandbox: ContactsImportSandbox,
  manager: SandboxUser,
  enabled: boolean,
  organizationId?: string,
): Promise<void> {
  const path = `/api/integrations/${MS365_INTEGRATION_ID}/credentials`
  const foreignOrganization = organizationId && organizationId !== manager.organizationId
  const data = {
    credentials: {
      clientId: `tc-ms365-contacts-client-${sandbox.stamp}`,
      clientSecret: `tc-ms365-contacts-secret-${sandbox.stamp}`,
      tenantId: '',
      scopes: '',
      contactsImportEnabled: enabled,
    },
  }
  const response = foreignOrganization
    ? await apiRequest(sandbox.request, 'PUT', path, {
        token: sandbox.rootToken,
        data,
        headers: { Cookie: `om_selected_tenant=${sandbox.tenantId}; om_selected_org=${organizationId}` },
      })
    : await callAs(sandbox, manager, 'PUT', path, { organizationId, data })
  expect(response.status(), `PUT channel_ms365 credentials: ${await response.text()}`).toBe(200)
}

export function graphContact(
  id: string,
  input: { displayName?: string; givenName?: string; surname?: string; email?: string; companyName?: string; jobTitle?: string } = {},
): GraphContactInput {
  const contact: GraphContactInput = { id }
  if (input.displayName !== undefined) contact.displayName = input.displayName
  if (input.givenName !== undefined) contact.givenName = input.givenName
  if (input.surname !== undefined) contact.surname = input.surname
  if (input.email) contact.emailAddresses = [{ address: input.email, name: input.displayName ?? input.email }]
  if (input.companyName !== undefined) contact.companyName = input.companyName
  if (input.jobTitle !== undefined) contact.jobTitle = input.jobTitle
  return contact
}

export function namedContact(id: string, givenName: string, surname: string, email?: string, companyName?: string): GraphContactInput {
  return graphContact(id, { displayName: `${givenName} ${surname}`, givenName, surname, email, companyName })
}

export async function fetchContactsPage(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  options: { cursor?: string; pageSize?: number; organizationId?: string } = {},
): Promise<APIResponse> {
  const params = new URLSearchParams()
  if (options.cursor) params.set('cursor', options.cursor)
  if (options.pageSize) params.set('pageSize', String(options.pageSize))
  const query = params.toString()
  return callAs(sandbox, user, 'GET', query ? `${CONTACTS_PATH}?${query}` : CONTACTS_PATH, {
    organizationId: options.organizationId,
  })
}

export async function listAllContacts(sandbox: ContactsImportSandbox, user: SandboxUser): Promise<ContactItem[]> {
  const items: ContactItem[] = []
  let cursor: string | undefined
  for (let pageIndex = 0; pageIndex < 50; pageIndex += 1) {
    const response = await fetchContactsPage(sandbox, user, { cursor, pageSize: 100 })
    expect(response.status(), `GET contacts: ${await response.text()}`).toBe(200)
    const body = (await readJsonSafe<ContactsPage>(response)) as ContactsPage
    items.push(...body.items)
    if (!body.hasMore || !body.nextCursor) return items
    cursor = body.nextCursor
  }
  throw new Error('[internal] contacts paging did not terminate')
}

export function contactById(items: ContactItem[], contactId: string): ContactItem {
  const found = items.find((item) => item.contactId === contactId)
  expect(found, `contact ${contactId} should be listed`).toBeTruthy()
  return found as ContactItem
}

export async function startImport(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  items: ImportItemInput[],
  organizationId?: string,
): Promise<APIResponse> {
  return callAs(sandbox, user, 'POST', CONTACTS_IMPORTS_PATH, { data: { items }, organizationId })
}

export async function startImportOk(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  items: ImportItemInput[],
): Promise<{ importId: string; progressJobId: string }> {
  const response = await startImport(sandbox, user, items)
  expect(response.status(), `POST contacts/imports: ${await response.text()}`).toBe(202)
  const body = await readJsonSafe<{ importId?: string; progressJobId?: string }>(response)
  expect(typeof body?.importId).toBe('string')
  return { importId: body?.importId as string, progressJobId: body?.progressJobId as string }
}

export function getImport(sandbox: ContactsImportSandbox, user: SandboxUser, importId: string): Promise<APIResponse> {
  return callAs(sandbox, user, 'GET', `${CONTACTS_IMPORTS_PATH}/${encodeURIComponent(importId)}`)
}

export function cancelImport(sandbox: ContactsImportSandbox, user: SandboxUser, importId: string): Promise<APIResponse> {
  return callAs(sandbox, user, 'DELETE', `${CONTACTS_IMPORTS_PATH}/${encodeURIComponent(importId)}`)
}

export async function readImport(sandbox: ContactsImportSandbox, user: SandboxUser, importId: string): Promise<ImportRecord> {
  const response = await getImport(sandbox, user, importId)
  expect(response.status(), `GET contacts/imports/${importId}: ${await response.text()}`).toBe(200)
  return (await readJsonSafe<ImportRecord>(response)) as ImportRecord
}

export async function drainContactsImportQueue(): Promise<void> {
  try {
    await drainIntegrationQueue(CONTACTS_IMPORT_QUEUE)
  } catch (error) {
    if (!integrationWorkersAreManaged()) throw error
  }
}

export async function waitForImportStatus(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  importId: string,
  statuses: ImportStatus[],
  options: { timeoutMs?: number; drain?: boolean; intervalsMs?: number[] } = {},
): Promise<ImportRecord> {
  if (options.drain !== false) await drainContactsImportQueue()
  let latest: ImportRecord | null = null
  await expect
    .poll(
      async () => {
        latest = await readImport(sandbox, user, importId)
        return statuses.includes(latest.status)
      },
      {
        timeout: options.timeoutMs ?? 90_000,
        intervals: options.intervalsMs ?? [250, 500, 1_000, 2_000],
        message: `import ${importId} should reach one of ${statuses.join(', ')}`,
      },
    )
    .toBe(true)
  return latest as unknown as ImportRecord
}

export function waitForImportTerminal(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  importId: string,
  options: { timeoutMs?: number } = {},
): Promise<ImportRecord> {
  return waitForImportStatus(sandbox, user, importId, TERMINAL_IMPORT_STATUSES, options)
}

export function missingContactItems(prefix: string, count: number): ImportItemInput[] {
  return Array.from({ length: count }, (_unused, index) => ({
    contactId: `${prefix}-missing-${index}`,
    company: { action: 'none' as const },
  }))
}

export async function readImportRow(importId: string): Promise<ImportRow | null> {
  return withClient(async (client) => {
    const result = await client.query<ImportRow>(
      `select id, user_id, status, error_code, request_items, result_items, progress_job_id, attempt_id,
         cancel_requested_at, updated_at
       from channel_ms365_contact_imports where id = $1`,
      [importId],
    )
    return result.rows[0] ?? null
  })
}

export async function listImportIdsForUser(userId: string): Promise<string[]> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      'select id from channel_ms365_contact_imports where user_id = $1 order by created_at desc',
      [userId],
    )
    return result.rows.map((row) => row.id)
  })
}

/**
 * The link row an interrupted import leaves behind (written before the person is
 * created). No HTTP path produces one deterministically, so the fixture inserts
 * it, pointing at a terminal import of the same user.
 */
export async function seedPendingLink(input: {
  tenantId: string
  organizationId: string
  userId: string
  contactId: string
  importId: string
}): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      `insert into channel_ms365_contact_import_links
         (id, tenant_id, organization_id, user_id, graph_contact_id, state, import_id, created_at, updated_at)
       values (gen_random_uuid(), $1, $2, $3, $4, 'pending', $5, now(), now())`,
      [input.tenantId, input.organizationId, input.userId, input.contactId, input.importId],
    )
  })
}

/**
 * Soft-deletes a channel the way `DELETE /api/communication_channels/channels/:id`
 * does. That route only finds channels in the caller's JWT organization, so the
 * owner of a channel stored without an organization (who has a home
 * organization) cannot reach it over HTTP.
 */
export async function softDeleteChannelInDb(channelId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      `update communication_channels
       set deleted_at = now(), is_active = false, credentials_ref = null, updated_at = now()
       where id = $1`,
      [channelId],
    )
  })
}

type EncryptionMapRow = { tenant_id: string | null; organization_id: string | null; fields_json: unknown }

function mapEncryptsField(row: EncryptionMapRow, field: string): boolean {
  if (!Array.isArray(row.fields_json)) return false
  return row.fields_json.some((rule: unknown) => (
    typeof rule === 'object' && rule !== null && 'field' in rule && rule.field === field
  ))
}

/**
 * Mirrors `TenantDataEncryptionService`: the most specific live map wins, in the order
 * (tenant, organization) → (tenant, null) → (null, null). Sandbox organizations are inserted by
 * raw SQL, so they only get an organization-scoped map from `seedContactImportEncryptionMap`.
 */
export async function isContactImportEncryptionMapActive(tenantId: string, organizationId: string): Promise<boolean> {
  if (!isTenantDataEncryptionEnabled()) return false
  return withClient(async (client) => {
    const result = await client.query<EncryptionMapRow>(
      `select tenant_id::text as tenant_id, organization_id::text as organization_id, fields_json
       from encryption_maps
       where entity_id = $1
         and is_active = true
         and deleted_at is null
         and ((tenant_id = $2 and (organization_id = $3 or organization_id is null))
              or (tenant_id is null and organization_id is null))`,
      [CONTACT_IMPORT_ENCRYPTION_ENTITY_ID, tenantId, organizationId],
    )
    const scopes: Array<[string | null, string | null]> = [[tenantId, organizationId], [tenantId, null], [null, null]]
    for (const [scopeTenantId, scopeOrganizationId] of scopes) {
      const matches = result.rows.filter((row) => row.tenant_id === scopeTenantId && row.organization_id === scopeOrganizationId)
      if (matches.length > 0) return matches.some((row) => mapEncryptsField(row, CONTACT_IMPORT_ENCRYPTED_FIELD))
    }
    return false
  })
}

export async function seedContactImportEncryptionMap(sandbox: ContactsImportSandbox, organizationId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at)
       values (gen_random_uuid(), $1, $2, $3, $4::jsonb, true, now(), now())
       on conflict do nothing`,
      [
        CONTACT_IMPORT_ENCRYPTION_ENTITY_ID,
        sandbox.tenantId,
        organizationId,
        JSON.stringify([{ field: CONTACT_IMPORT_ENCRYPTED_FIELD, hashField: null }]),
      ],
    )
  })
}

export async function revokeUserFeatures(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  features: string[],
): Promise<void> {
  const response = await apiRequest(sandbox.request, 'PUT', '/api/auth/users/acl', {
    token: sandbox.rootToken,
    data: { userId: user.id, tenantId: user.tenantId, features, organizations: [user.organizationId] },
  })
  expect(response.status(), `PUT /api/auth/users/acl: ${await response.text()}`).toBe(200)
}

export async function createCompanyWithDomain(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  input: { displayName: string; domain: string },
): Promise<string> {
  const response = await callAs(sandbox, user, 'POST', '/api/customers/companies', {
    data: { displayName: input.displayName, domain: input.domain },
  })
  expect(response.ok(), `POST /api/customers/companies: ${response.status()} ${await response.text()}`).toBe(true)
  const body = await readJsonSafe<{ id?: string; entityId?: string }>(response)
  const id = body?.id ?? body?.entityId
  expect(typeof id).toBe('string')
  sandbox.companies.push({ id: id as string, organizationId: user.organizationId })
  return id as string
}

export async function createPersonWithEmail(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  input: { firstName: string; lastName: string; email: string },
): Promise<string> {
  const response = await callAs(sandbox, user, 'POST', '/api/customers/people', {
    data: {
      firstName: input.firstName,
      lastName: input.lastName,
      displayName: `${input.firstName} ${input.lastName}`,
      primaryEmail: input.email,
    },
  })
  expect(response.ok(), `POST /api/customers/people: ${response.status()} ${await response.text()}`).toBe(true)
  const body = await readJsonSafe<{ id?: string; entityId?: string }>(response)
  const id = body?.id ?? body?.entityId
  expect(typeof id).toBe('string')
  sandbox.people.push({ id: id as string, organizationId: user.organizationId })
  return id as string
}

export type PersonRecord = {
  id: string
  display_name: string | null
  source: string | null
  owner_user_id: string | null
  primary_email: string | null
  company_entity_id: string | null
}

export async function readPerson(
  sandbox: ContactsImportSandbox,
  user: SandboxUser,
  personEntityId: string,
): Promise<PersonRecord | null> {
  const response = await callAs(sandbox, user, 'GET', `/api/customers/people?id=${encodeURIComponent(personEntityId)}`)
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items?: PersonRecord[] }>(response)
  return body?.items?.[0] ?? null
}

export async function deletePerson(sandbox: ContactsImportSandbox, user: SandboxUser, personEntityId: string): Promise<void> {
  const response = await callAs(sandbox, user, 'DELETE', `/api/customers/people?id=${encodeURIComponent(personEntityId)}`)
  expect(response.ok(), `DELETE /api/customers/people: ${response.status()} ${await response.text()}`).toBe(true)
}

export async function loginAsSandboxUser(page: Page, user: SandboxUser): Promise<void> {
  const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
  await page.context().addCookies([
    { name: 'om_demo_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
    { name: 'om_cookie_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
    { name: 'om_feedback_suppress', value: '1', url: baseUrl, sameSite: 'Lax' },
    { name: 'om_selected_tenant', value: user.tenantId, url: baseUrl, sameSite: 'Lax' },
    { name: 'om_selected_org', value: user.organizationId, url: baseUrl, sameSite: 'Lax' },
  ])
  const form = new URLSearchParams({ email: user.email, password: user.password })
  const response = await page.request.post('/api/auth/login', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    data: form.toString(),
  })
  expect(response.ok(), `POST /api/auth/login returned ${response.status()}`).toBe(true)
  await page.goto('/backend', { waitUntil: 'domcontentloaded' })
  await expect(page).toHaveURL(/\/backend(?:\/.*)?$/)
}

async function collectImportedRecordIds(organizationIds: string[]): Promise<{ people: TrackedRecord[]; companies: TrackedRecord[] }> {
  if (organizationIds.length === 0) return { people: [], companies: [] }
  return withClient(async (client) => {
    const people = await client.query<{ id: string; organization_id: string }>(
      `select distinct person_entity_id::text as id, organization_id::text as organization_id
       from channel_ms365_contact_import_links
       where organization_id = any($1::uuid[]) and person_entity_id is not null`,
      [organizationIds],
    )
    const results = await client.query<{ organization_id: string; entry: { personEntityId?: unknown; companyEntityId?: unknown; companyOutcome?: unknown } }>(
      `select organization_id::text as organization_id, entry
       from channel_ms365_contact_imports, jsonb_array_elements(coalesce(result_items, '[]'::jsonb)) as entry
       where organization_id = any($1::uuid[])`,
      [organizationIds],
    )
    const peopleRecords: TrackedRecord[] = people.rows.map((row) => ({ id: row.id, organizationId: row.organization_id }))
    const companyRecords: TrackedRecord[] = []
    for (const row of results.rows) {
      if (typeof row.entry.personEntityId === 'string') {
        peopleRecords.push({ id: row.entry.personEntityId, organizationId: row.organization_id })
      }
      if (row.entry.companyOutcome === 'created' && typeof row.entry.companyEntityId === 'string') {
        companyRecords.push({ id: row.entry.companyEntityId, organizationId: row.organization_id })
      }
    }
    return { people: peopleRecords, companies: companyRecords }
  })
}

function uniqueRecords(records: TrackedRecord[]): TrackedRecord[] {
  const seen = new Set<string>()
  return records.filter((record) => {
    if (seen.has(record.id)) return false
    seen.add(record.id)
    return true
  })
}

async function deleteCrmRecords(sandbox: ContactsImportSandbox, path: string, records: TrackedRecord[]): Promise<void> {
  for (const record of uniqueRecords(records)) {
    const token = sandbox.cleanupTokens.get(record.organizationId)
    if (!token) continue
    await apiRequest(sandbox.request, 'DELETE', `${path}?id=${encodeURIComponent(record.id)}`, { token }).catch(() => undefined)
  }
}

/**
 * Removes the per-organization retention schedules the first import registers.
 * The Playwright helpers reach the app only over HTTP and Postgres, not its DI
 * container, so `schedulerService.unregister()` is not available here, and the
 * scheduler API's DELETE only soft-deletes the row. Deleting the
 * `scheduled_jobs` rows is a full cleanup for the local (database-polled)
 * scheduler strategy the integration environment runs; under the BullMQ
 * strategy the repeatable job would stay in Redis, and each of its runs would
 * find no schedule row and skip.
 */
async function deleteRetentionSchedulesInDb(organizationIds: string[]): Promise<void> {
  await withClient(async (client) => {
    await client.query(`delete from scheduled_jobs where organization_id = any($1::uuid[]) and source_module = $2`, [
      organizationIds,
      MS365_INTEGRATION_ID,
    ])
  })
}

export async function disposeContactsImportSandbox(sandbox: ContactsImportSandbox | null): Promise<void> {
  if (!sandbox) return
  const organizationIds = [...sandbox.organizationIds]
  const imported = await collectImportedRecordIds(organizationIds).catch(() => ({ people: [], companies: [] }))
  await deleteCrmRecords(sandbox, '/api/customers/people', [...imported.people, ...sandbox.people])
  await deleteCrmRecords(sandbox, '/api/customers/companies', [...imported.companies, ...sandbox.companies])
  if (organizationIds.length > 0) {
    await withClient(async (client) => {
      for (const table of [
        'channel_ms365_contact_import_links',
        'channel_ms365_contact_imports',
        'communication_channels',
        'customer_dictionary_entries',
        'customer_settings',
        'progress_jobs',
        'encryption_maps',
      ]) {
        await client.query(`delete from ${table} where organization_id = any($1::uuid[])`, [organizationIds]).catch(() => undefined)
      }
    }).catch(() => undefined)
    await deleteRetentionSchedulesInDb(organizationIds).catch(() => undefined)
  }
  for (const organizationId of organizationIds) {
    await deleteIntegrationCredentialsInDb(organizationId).catch(() => undefined)
  }
  const userIds = sandbox.users.map((user) => user.id)
  if (userIds.length > 0) {
    await withClient(async (client) => {
      await client.query('delete from communication_channels where user_id = any($1::uuid[])', [userIds]).catch(() => undefined)
      await client.query('delete from integration_credentials where user_id = any($1::uuid[])', [userIds]).catch(() => undefined)
    }).catch(() => undefined)
  }
  for (const user of [...sandbox.users].reverse()) {
    await apiRequest(sandbox.request, 'DELETE', `/api/auth/users?id=${encodeURIComponent(user.id)}`, {
      token: sandbox.rootToken,
      headers: { Cookie: `om_selected_tenant=${user.tenantId}; om_selected_org=${user.organizationId}` },
    }).catch(() => undefined)
    await deleteUserAclInDb(user.id).catch(() => undefined)
  }
  for (const organizationId of [...organizationIds].reverse()) {
    await deleteOrganizationInDb(organizationId).catch(() => undefined)
  }
}
