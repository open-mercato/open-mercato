import { expect, type APIResponse } from '@playwright/test'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { compareCodeUnits } from '../../lib/resolution'
import { DEAL_ENTITY, type RelationshipTenant } from './relationshipTenant'

export const RECORD_SHARES_PATH = '/api/access_scopes/record-shares'
export const SHARE_FEATURES = ['access_scopes.record_shares.view', 'access_scopes.record_shares.share']
export const SELLER_FEATURES = ['customers.deals.view', 'customers.deals.manage', 'customers.activities.view', 'search.view']

export type ShareGranteeKind = 'user' | 'team' | 'role'
export type ShareResult = { id: string; updatedAt: string; effective: boolean; changed: boolean }

export function codeUnitSorted(...ids: string[]): string[] {
  return [...ids].sort(compareCodeUnits)
}

export async function postShare(
  tenant: RelationshipTenant,
  token: string,
  recordId: string,
  granteeKind: ShareGranteeKind,
  granteeId: string,
  access: 'read' | 'edit' = 'read',
  entityId: string = DEAL_ENTITY,
): Promise<APIResponse> {
  return tenant.call('POST', RECORD_SHARES_PATH, { entityId, recordId, granteeKind, granteeId, access }, token)
}

export async function share(
  tenant: RelationshipTenant,
  token: string,
  recordId: string,
  granteeKind: ShareGranteeKind,
  granteeId: string,
  access: 'read' | 'edit' = 'read',
): Promise<ShareResult> {
  const response = await postShare(tenant, token, recordId, granteeKind, granteeId, access)
  const body = await readJsonSafe<Partial<ShareResult>>(response)
  expect(response.status(), `POST ${RECORD_SHARES_PATH} (${granteeKind} ${access}): ${JSON.stringify(body)}`).toBe(201)
  expect(typeof body?.id).toBe('string')
  const result = { id: String(body?.id), updatedAt: String(body?.updatedAt), effective: body?.effective === true, changed: body?.changed === true }
  tenant.defer(async () => {
    await tenant.call('DELETE', RECORD_SHARES_PATH, { id: result.id }, tenant.admin.token)
  })
  return result
}

export async function revoke(tenant: RelationshipTenant, token: string, shared: ShareResult): Promise<void> {
  const response = await tenant.call('DELETE', RECORD_SHARES_PATH, { id: shared.id, updatedAt: shared.updatedAt }, token)
  expect(response.status(), `DELETE ${RECORD_SHARES_PATH}: ${await response.text()}`).toBe(200)
}

export async function recordShares(
  tenant: RelationshipTenant,
  recordId: string,
): Promise<Array<{ id: string; granteeKind: string; granteeId: string; access: string }>> {
  const query = new URLSearchParams({ entityId: DEAL_ENTITY, recordId, pageSize: '100' })
  const response = await tenant.call('GET', `${RECORD_SHARES_PATH}?${query}`)
  const body = await readJsonSafe<{ items?: Array<{ id: string; granteeKind: string; granteeId: string; access: string }> }>(response)
  expect(response.status(), `GET ${RECORD_SHARES_PATH}: ${JSON.stringify(body)}`).toBe(200)
  return body?.items ?? []
}
