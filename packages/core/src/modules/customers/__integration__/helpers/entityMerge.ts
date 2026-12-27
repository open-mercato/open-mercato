import { createHash, randomUUID } from 'node:crypto'
import { expect, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import type { EntityMergeParticipantChoice, EntityMergeParticipantChoiceSelection } from '@open-mercato/shared/lib/entities/merge-participants'

export type MergeKind = 'people' | 'companies'
export type PreviewRecord = {
  id: string
  updatedAt: string
  fields: Record<string, unknown>
  customFields: Record<string, unknown>
  addresses: Array<{ id: string; name: string | null; isPrimary?: boolean }>
}
export type MergePreview = {
  left: PreviewRecord
  right: PreviewRecord
  participants: Array<{ participantId: string; sourceCount: number; survivorCount: number | null }>
  preflight: { choices: EntityMergeParticipantChoice[]; blockers: Array<{ code?: string }>; confirmations: Array<{ code: string }> }
}
export type OwnedRecord = { path: string; id: string }
export type Scope = { tenantId: string; organizationId: string }

export const CUSTOMER_ENTITY_ID = 'customers:customer_entity'

export function scopeOf(token: string): Scope {
  return getTokenContext(token)
}

export async function loadPreview(request: APIRequestContext, token: string, kind: MergeKind, leftId: string, rightId: string): Promise<MergePreview> {
  const response = await apiRequest(request, 'GET', `/api/customers/${kind}/merge?left=${leftId}&right=${rightId}`, { token })
  expect(response.status(), await response.text()).toBe(200)
  const body = await readJsonSafe<MergePreview>(response)
  expect(body?.left.id).toBe(leftId)
  expect(body?.right.id).toBe(rightId)
  return body!
}

export function selectionsFor(preview: MergePreview, side: 'left' | 'right' = 'left') {
  const choices: Record<string, EntityMergeParticipantChoiceSelection> = {}
  for (const choice of preview.preflight.choices) {
    choices[choice.key] = {
      side,
      left: choice.left.map(({ id, updatedAt }) => ({ id, updatedAt })),
      right: choice.right.map(({ id, updatedAt }) => ({ id, updatedAt })),
    }
  }
  return choices
}

export function mergeBody(preview: MergePreview, overrides: Record<string, unknown> = {}, side: 'left' | 'right' = 'left') {
  return {
    leftId: preview.left.id, rightId: preview.right.id,
    survivorId: preview.left.id, sourceId: preview.right.id,
    survivorUpdatedAt: preview.left.updatedAt, sourceUpdatedAt: preview.right.updatedAt,
    values: preview.left.fields, customFields: preview.left.customFields,
    primaryAddressId: null, confirmations: [], choices: selectionsFor(preview, side),
    ...overrides,
  }
}

export async function postMerge(request: APIRequestContext, token: string, kind: MergeKind, body: Record<string, unknown>): Promise<APIResponse> {
  return apiRequest(request, 'POST', `/api/customers/${kind}/merge`, { token, data: body })
}

export async function createOwned(
  request: APIRequestContext,
  token: string,
  path: string,
  data: Record<string, unknown>,
  owned: OwnedRecord[],
  deletePath: string = path,
): Promise<string> {
  const response = await apiRequest(request, 'POST', path, { token, data })
  expect(response.ok(), `POST ${path}: ${await response.text()}`).toBeTruthy()
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(body?.id, `POST ${path} should return id`).toBeTruthy()
  owned.push({ path: deletePath, id: body!.id! })
  return body!.id!
}

export async function createPerson(request: APIRequestContext, token: string, stamp: string, label: string, owned: OwnedRecord[], extra: Record<string, unknown> = {}): Promise<string> {
  return createOwned(request, token, '/api/customers/people', { firstName: 'Merge', lastName: label, displayName: `Merge ${label} ${stamp}`, ...extra }, owned)
}

export async function createCompany(request: APIRequestContext, token: string, stamp: string, label: string, owned: OwnedRecord[], extra: Record<string, unknown> = {}): Promise<string> {
  return createOwned(request, token, '/api/customers/companies', { displayName: `Merge ${label} ${stamp}`, ...extra }, owned)
}

export async function cleanupOwned(request: APIRequestContext, token: string, owned: OwnedRecord[]) {
  const failures: string[] = []
  for (const record of [...owned].reverse()) {
    const response = await apiRequest(request, 'DELETE', `${record.path}?id=${record.id}`, { token })
    if (![200, 204, 404].includes(response.status())) failures.push(`${record.path}: ${response.status()} ${await response.text()}`)
  }
  expect(failures, 'All owned fixtures should be removed').toEqual([])
}

export async function listItems<T = Record<string, unknown>>(request: APIRequestContext, token: string, path: string): Promise<T[]> {
  const response = await apiRequest(request, 'GET', path, { token })
  expect(response.status(), `GET ${path}: ${await response.text()}`).toBe(200)
  return (await readJsonSafe<{ items?: T[] }>(response))?.items ?? []
}

export async function listOwnedRows<T = Record<string, unknown>>(request: APIRequestContext, token: string, kind: MergeKind, id: string): Promise<T[]> {
  return listItems<T>(request, token, `/api/customers/${kind}?id=${id}`)
}

export async function sqlRows<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return withClient(async (client) => (await client.query<T>(sql, params)).rows)
}

export async function exec(sql: string, params: unknown[] = []): Promise<void> {
  await withClient(async (client) => { await client.query(sql, params) })
}

export async function insertSalesOrder(scope: Scope, customerId: string, number: string, snapshot: string): Promise<string> {
  const id = randomUUID()
  await exec(
    `insert into sales_orders (id, organization_id, tenant_id, order_number, customer_entity_id, currency_code, customer_snapshot, created_at, updated_at)
     values ($1,$2,$3,$4,$5,'PLN',$6::jsonb, now(), now())`,
    [id, scope.organizationId, scope.tenantId, number, customerId, JSON.stringify({ customer: { id: customerId, displayName: snapshot } })],
  )
  return id
}

export async function insertSalesQuote(scope: Scope, customerId: string, number: string): Promise<string> {
  const id = randomUUID()
  await exec(
    `insert into sales_quotes (id, organization_id, tenant_id, quote_number, customer_entity_id, currency_code, customer_snapshot, created_at, updated_at)
     values ($1,$2,$3,$4,$5,'PLN','{}'::jsonb, now(), now())`,
    [id, scope.organizationId, scope.tenantId, number, customerId],
  )
  return id
}

export async function insertCustomerGroup(scope: Scope, code: string): Promise<string> {
  const id = randomUUID()
  await exec(
    `insert into customer_groups (id, organization_id, tenant_id, code, name, kind, priority, is_active, created_at, updated_at)
     values ($1,$2,$3,$4,$5,'static',$6,true,now(),now())`,
    [id, scope.organizationId, scope.tenantId, code, code, 1_000_000 + Math.floor(Math.random() * 1_000_000_000)],
  )
  return id
}

export async function insertGroupMembership(scope: Scope, groupId: string, customerId: string): Promise<string> {
  const id = randomUUID()
  await exec(
    `insert into customer_group_memberships (id, organization_id, tenant_id, group_id, customer_id, source, created_at, updated_at)
     values ($1,$2,$3,$4,$5,'manual',now(),now())`,
    [id, scope.organizationId, scope.tenantId, groupId, customerId],
  )
  return id
}

export async function insertIntegrationMapping(scope: Scope, customerId: string, integrationId: string, externalId: string): Promise<string> {
  const id = randomUUID()
  await exec(
    `insert into sync_external_id_mappings (id, integration_id, internal_entity_type, internal_entity_id, external_id, sync_status, organization_id, tenant_id, created_at, updated_at)
     values ($1,$2,'customers:customer_entity',$3,$4,'synced',$5,$6,now(),now())`,
    [id, integrationId, customerId, externalId, scope.organizationId, scope.tenantId],
  )
  return id
}

export async function insertPortalUser(scope: Scope, personId: string, email: string): Promise<string> {
  const id = randomUUID()
  await exec(
    `insert into customer_users (id, tenant_id, organization_id, email, email_hash, display_name, person_entity_id, is_active, created_at)
     values ($1,$2,$3,$4,$7,$5,$6,true,now())`,
    [id, scope.tenantId, scope.organizationId, email.toLowerCase(), `Merge portal ${email}`, personId, createHash('sha256').update(email.toLowerCase()).digest('hex')],
  )
  return id
}

export async function deleteByIds(table: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await exec(`delete from ${table} where id = any($1::uuid[])`, [ids])
}

export async function loginToken(request: APIRequestContext) {
  return getAuthToken(request, 'admin')
}

export { randomUUID }

export type ViewOnlyUser = { token: string; cleanup: () => Promise<void> }

export async function createViewOnlyUser(
  request: APIRequestContext,
  superadminToken: string,
  scope: Scope,
  stamp: string,
  features: string[] = ['customers.people.view', 'customers.companies.view'],
): Promise<ViewOnlyUser> {
  const password = `QA-${randomUUID()}!aA1`
  const email = `qa-entity-merge-view-${stamp}@example.com`
  let roleId: string | null = null
  let userId: string | null = null
  const cleanup = async () => {
    await deleteUserIfExists(request, superadminToken, userId)
    await deleteRoleIfExists(request, superadminToken, roleId)
  }
  try {
    roleId = await createRoleFixture(request, superadminToken, { name: `qa-entity-merge-view-${stamp}`, tenantId: scope.tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId,
      features,
      organizations: [scope.organizationId],
    })
    userId = await createUserFixture(request, superadminToken, { email, password, organizationId: scope.organizationId, roles: [roleId], name: `QA entity merge view ${stamp}` })
    const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
    return { token, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}

export async function createDocumentLinkedTo(
  request: APIRequestContext,
  token: string,
  scope: Scope,
  title: string,
  customerIds: Array<{ id: string; kind: 'person' | 'company' }>,
): Promise<{ documentId: string; linkIds: string[] }> {
  const response = await apiRequest(request, 'POST', '/api/documents', { token, data: { title, folderId: null } })
  expect(response.status(), await response.text()).toBe(201)
  const documentId = (await readJsonSafe<{ id: string }>(response))!.id
  const linkIds: string[] = []
  for (const customer of customerIds) {
    const id = randomUUID()
    await exec(
      `insert into document_entity_links (id, organization_id, tenant_id, document_id, customer_entity_id, customer_kind, label_snapshot, href_snapshot, source, created_by_user_id, created_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,'merge qa','/backend/documents','manual',$7,now(),now())`,
      [id, scope.organizationId, scope.tenantId, documentId, customer.id, customer.kind, randomUUID()],
    )
    linkIds.push(id)
  }
  return { documentId, linkIds }
}

export async function deleteDocument(request: APIRequestContext, token: string, documentId: string): Promise<void> {
  await exec('delete from document_entity_links where document_id = $1', [documentId])
  await apiRequest(request, 'DELETE', `/api/documents/${documentId}`, { token }).catch(() => undefined)
}

export async function insertStaffProject(scope: Scope, customerId: string, code: string): Promise<string> {
  const id = randomUUID()
  await exec(
    `insert into staff_time_projects (id, tenant_id, organization_id, name, code, customer_id, created_at, updated_at)
     values ($1,$2,$3,$4,$4,$5,now(),now())`,
    [id, scope.tenantId, scope.organizationId, code, customerId],
  )
  return id
}

export async function insertCart(scope: Scope, customerId: string, customerIds: string[] | null): Promise<string> {
  const id = randomUUID()
  await exec(
    `insert into carts (id, organization_id, tenant_id, token_hash, channel, currency_code, locale, tax_mode, buyer_digest, totals, totals_computed_at, last_activity_at, expires_at, customer_id, customer_ids, created_at, updated_at)
     values ($1,$2,$3,$4,'web','PLN','en','net','x','{}'::jsonb,now(),now(),now() + interval '1 day',$5,$6::jsonb,now(),now())`,
    [id, scope.organizationId, scope.tenantId, randomUUID(), customerId, customerIds ? JSON.stringify(customerIds) : null],
  )
  return id
}

export async function insertWarrantyClaim(scope: Scope, customerId: string, number: string): Promise<string> {
  const id = randomUUID()
  await exec(
    `insert into warranty_claims (id, organization_id, tenant_id, claim_number, claim_type, customer_id, created_at, updated_at)
     values ($1,$2,$3,$4,'customer',$5,now(),now())`,
    [id, scope.organizationId, scope.tenantId, number, customerId],
  )
  return id
}

export async function insertExternalConversation(scope: Scope, contactPersonId: string): Promise<string> {
  const id = randomUUID()
  await exec(
    `insert into external_conversations (id, channel_id, external_conversation_id, contact_person_id, tenant_id, organization_id, created_at, updated_at)
     values ($1,$2,$3,$4,$5,$6,now(),now())`,
    [id, randomUUID(), `mq-${id}`, contactPersonId, scope.tenantId, scope.organizationId],
  )
  return id
}
