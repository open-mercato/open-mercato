import { expect, test } from '@playwright/test'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { readErrorCode } from '../helpers/accessScopes'
import { DEAL_ENTITY, RelationshipTenant } from '../helpers/relationshipTenant'
import {
  clearFieldPolicies,
  compareCodeUnits,
  DEFAULT_MASK,
  dealDetail,
  editFeature,
  FIELD_QUERY_DENIED,
  FIELD_READ_ONLY,
  grantUserFeatures,
  revealFeature,
  SELLER_FEATURES,
  setFieldPolicy,
} from '../helpers/fieldPolicies'

/**
 * TC-ACCESS-SCOPES-016: field writes, record history and the reveal endpoint.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 7 integration tests).
 * Deal field binding from the test-only `access_scope_fixtures` module; every test in its own tenant.
 *
 * Covers: a read-only field write is 403 `ACCESS_SCOPE_FIELD_READ_ONLY`; posting the mask of a
 * masked numeric field counts as unchanged (the CRUD `stripUnchangedFields` round trip, before zod);
 * forged tokens and guessed values are rejected; a derived field is never written; the edit feature
 * unlocks the write. Record history (action-log list and CSV export) masks or drops governed fields
 * per entry company and refuses a `fieldName` filter on a hidden field. The reveal endpoint returns the
 * value to a holder, 403 without the feature, 404 for an unreadable record, 422 for a derived field,
 * writes an audit entry without the value, and is rate limited (opt-in: rate limits are off in the integration
 * environment unless the app runs with `OM_TEST_RATE_LIMIT_MODE=enabled`).
 */

const ALL = '__all__'
const REVEAL_API = '/api/access_scopes/fields/reveal'
const REVEAL_RATE_LIMIT_POINTS = Number(process.env.RATE_LIMIT_ACCESS_SCOPES_FIELD_REVEAL_POINTS ?? 30)

type ActionItem = {
  commandId?: string
  actorUserId?: string | null
  resourceId?: string | null
  snapshotBefore?: unknown
  snapshotAfter?: { deal?: Record<string, unknown> } | null
  changes?: Record<string, unknown> | null
  context?: Record<string, unknown> | null
}

async function updateDeal(tenant: RelationshipTenant, token: string, organizationId: string, data: Record<string, unknown>) {
  return tenant.call('PUT', '/api/customers/deals', data, token, organizationId)
}

async function dealActions(tenant: RelationshipTenant, token: string, dealId: string, organizationId: string, extra: Record<string, string> = {}) {
  const query = new URLSearchParams({ resourceId: dealId, organizationId, pageSize: '50', ...extra })
  return tenant.call('GET', `/api/audit_logs/audit-logs/actions?${query}`, undefined, token, ALL)
}

async function latestUpdate(tenant: RelationshipTenant, token: string, dealId: string, organizationId: string): Promise<ActionItem> {
  const response = await dealActions(tenant, token, dealId, organizationId)
  const body = await readJsonSafe<{ items?: ActionItem[] }>(response)
  expect(response.status(), 'GET audit-logs actions').toBe(200)
  const update = (body?.items ?? []).find((item) => item.commandId === 'customers.deals.update')
  expect(update, `an update entry for ${dealId}`).toBeTruthy()
  return update as ActionItem
}

async function historyCsv(tenant: RelationshipTenant, token: string, dealId: string, organizationId: string): Promise<string> {
  const query = new URLSearchParams({ resourceId: dealId, organizationId })
  const response = await tenant.call('GET', `/api/audit_logs/audit-logs/actions/export?${query}`, undefined, token, ALL)
  const text = await response.text()
  expect(response.status(), `history export: ${text.slice(0, 200)}`).toBe(200)
  return text
}

async function reveal(tenant: RelationshipTenant, token: string, recordId: string, field: string) {
  return tenant.call('POST', REVEAL_API, { entityId: DEAL_ENTITY, recordId, field }, token, ALL)
}

test.describe('TC-ACCESS-SCOPES-016: field writes, history and reveal', () => {
  test('read-only writes are refused, the mask round trip keeps the stored value, forged values and derived fields are not written', async ({ request }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'field-writes')
    try {
      const home = tenant.organizationId
      const rep = await tenant.user('rep', SELLER_FEATURES, null)
      const editor = await tenant.user('editor', [...SELLER_FEATURES, editFeature('value_amount')], null)
      await setFieldPolicy(tenant, 'value_amount', 'masked')
      await setFieldPolicy(tenant, 'description', 'masked', { maskRule: { kind: 'fixed', text: 'REDACTED' } })
      await setFieldPolicy(tenant, 'probability', 'read_only')
      const deal = await tenant.deal('writes', null, { valueAmount: 1250, valueCurrency: 'USD', probability: 40, description: 'plan' })

      const readOnly = await updateDeal(tenant, rep.token, home, { id: deal, probability: 55 })
      expect(readOnly.status(), `writing a read-only field: ${await readOnly.text()}`).toBe(403)
      expect(await readErrorCode(readOnly)).toBe(FIELD_READ_ONLY)
      expect((await readJsonSafe<{ fields?: string[] }>(readOnly))?.fields).toEqual(['probability'])

      const roundTrip = await updateDeal(tenant, rep.token, home, {
        id: deal,
        title: `QA field round trip ${tenant.marker}`,
        valueAmount: DEFAULT_MASK,
        description: 'REDACTED',
        probability: 40,
      })
      expect(roundTrip.status(), `posting the masks back with an unchanged read-only value: ${await roundTrip.text()}`).toBe(200)
      const afterRoundTrip = await dealDetail(tenant, tenant.admin.token, deal)
      expect(afterRoundTrip.title, 'the other change is saved').toBe(`QA field round trip ${tenant.marker}`)
      expect(String(afterRoundTrip.valueAmount), 'the masked numeric value is kept').toBe('1250')
      expect(afterRoundTrip.description, 'the masked text value is kept').toBe('plan')
      expect(afterRoundTrip.probability).toBe(40)

      const forgedText = await updateDeal(tenant, rep.token, home, { id: deal, description: 'REDACTED!' })
      expect(forgedText.status(), 'a forged mask token is a write').toBe(403)
      expect(await readErrorCode(forgedText)).toBe(FIELD_READ_ONLY)
      const guessed = await updateDeal(tenant, rep.token, home, { id: deal, valueAmount: 999 })
      expect(guessed.status(), 'a plain value for a masked field is a write').toBe(403)
      expect(await readErrorCode(guessed)).toBe(FIELD_READ_ONLY)
      const forgedNumber = await updateDeal(tenant, rep.token, home, { id: deal, valueAmount: `${DEFAULT_MASK}9` })
      expect(forgedNumber.ok(), `a forged numeric token is rejected: ${await forgedNumber.text()}`).toBe(false)

      const derived = await updateDeal(tenant, editor.token, home, { id: deal, weightedValue: 1, weighted_value: 1 })
      const derivedBody = await readJsonSafe<{ ignoredFields?: Array<{ key: string }> }>(derived)
      expect(derived.status()).toBe(200)
      expect((derivedBody?.ignoredFields ?? []).map((entry) => entry.key).sort(compareCodeUnits), 'a derived field is not writable').toEqual(['weightedValue', 'weighted_value'])

      const unlocked = await updateDeal(tenant, editor.token, home, { id: deal, valueAmount: 2000 })
      expect(unlocked.status(), `the edit feature unlocks the masked field: ${await unlocked.text()}`).toBe(200)
      const finalDeal = await dealDetail(tenant, tenant.admin.token, deal)
      expect(String(finalDeal.valueAmount)).toBe('2000')
      expect(finalDeal.description).toBe('plan')
      expect(finalDeal.probability).toBe(40)
    } finally {
      await clearFieldPolicies(tenant)
      await tenant.cleanup()
    }
  })

  test('record history masks or drops governed fields per company, also in the CSV export, and refuses a hidden fieldName filter', async ({ request }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'field-history')
    try {
      const home = tenant.organizationId
      const companyB = await tenant.organization('B')
      const auditor = await tenant.user('auditor', [...SELLER_FEATURES, 'audit_logs.*'], null)
      await grantUserFeatures(tenant, auditor.id, [revealFeature('value_amount')], [home])
      const secretBefore = `Draft${tenant.marker}`
      const secretAfter = `Final${tenant.marker}`
      const dealA = await tenant.deal('history A', null, { valueAmount: 1250, valueCurrency: 'USD', description: secretBefore })
      const dealB = await tenant.deal('history B', null, { valueAmount: 777, valueCurrency: 'USD', description: secretBefore }, companyB)
      await setFieldPolicy(tenant, 'value_amount', 'masked')
      await setFieldPolicy(tenant, 'description', 'hidden')
      expect((await updateDeal(tenant, tenant.admin.token, home, { id: dealA, valueAmount: 1300, description: secretAfter })).status()).toBe(200)
      expect((await updateDeal(tenant, tenant.admin.token, companyB, { id: dealB, valueAmount: 888, description: secretAfter })).status()).toBe(200)

      const entryA = await latestUpdate(tenant, auditor.token, dealA, home)
      const entryB = await latestUpdate(tenant, auditor.token, dealB, companyB)
      expect(String(entryA.snapshotAfter?.deal?.valueAmount), 'clear in the company of the reveal grant').toBe('1300')
      expect(entryB.snapshotAfter?.deal?.valueAmount, 'masked in the other company').toBe(DEFAULT_MASK)
      const textA = JSON.stringify(entryA)
      const textB = JSON.stringify(entryB)
      for (const text of [textA, textB]) {
        expect(text, 'the hidden field is dropped from snapshots and changes').not.toContain(secretBefore)
        expect(text).not.toContain(secretAfter)
      }
      expect(textB).not.toContain('888')
      expect(textB).not.toContain('777')

      const csvA = await historyCsv(tenant, auditor.token, dealA, home)
      const csvB = await historyCsv(tenant, auditor.token, dealB, companyB)
      expect(csvA).toContain('1300')
      expect(csvB, 'the CSV export masks the value').toContain(DEFAULT_MASK)
      expect(csvB).not.toContain('888')
      for (const csv of [csvA, csvB]) {
        expect(csv, 'the CSV export drops the hidden field').not.toContain(secretAfter)
        expect(csv).not.toContain(secretBefore)
      }

      const byHiddenField = await dealActions(tenant, auditor.token, dealB, companyB, { fieldName: 'description' })
      expect(byHiddenField.status(), 'filtering history by a hidden field is an oracle').toBe(403)
      expect(await readErrorCode(byHiddenField)).toBe(FIELD_QUERY_DENIED)
      const byOtherField = await dealActions(tenant, auditor.token, dealB, companyB, { fieldName: 'title' })
      expect(byOtherField.status()).toBe(200)

      const adminEntry = await latestUpdate(tenant, tenant.admin.token, dealB, companyB)
      expect(String(adminEntry.snapshotAfter?.deal?.valueAmount), 'a holder of every unlock sees the history').toBe('888')
    } finally {
      await clearFieldPolicies(tenant)
      await tenant.cleanup()
    }
  })

  test('the reveal endpoint answers holders per company, audits without the value, and refuses the rest', async ({ request }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'field-reveal')
    try {
      const home = tenant.organizationId
      const companyB = await tenant.organization('B')
      const holder = await tenant.user('holder', SELLER_FEATURES, null)
      await grantUserFeatures(tenant, holder.id, [revealFeature('value_amount'), revealFeature('description')], [home])
      const plain = await tenant.user('plain', SELLER_FEATURES, null)
      const homeOnly = await tenant.user('home-only', [...SELLER_FEATURES, revealFeature('value_amount')], [home])
      await setFieldPolicy(tenant, 'value_amount', 'masked')
      await setFieldPolicy(tenant, 'description', 'hidden')
      const secret = `Hush${tenant.marker}`
      const dealA = await tenant.deal('reveal A', null, { valueAmount: 1250, valueCurrency: 'USD', description: secret })
      const dealB = await tenant.deal('reveal B', null, { valueAmount: 777, valueCurrency: 'USD' }, companyB)

      const value = await reveal(tenant, holder.token, dealA, 'valueAmount')
      const valueBody = await readJsonSafe<{ field?: string; value?: unknown; revealRequiresAction?: boolean }>(value)
      expect(value.status()).toBe(200)
      expect(valueBody?.field).toBe('value_amount')
      expect(String(valueBody?.value)).toBe('1250')
      expect(value.headers()['cache-control']).toContain('no-store')
      const hidden = await reveal(tenant, holder.token, dealA, 'description')
      expect(hidden.status()).toBe(200)
      expect((await readJsonSafe<{ value?: unknown }>(hidden))?.value).toBe(secret)

      const otherCompany = await reveal(tenant, holder.token, dealB, 'value_amount')
      expect(otherCompany.status(), 'no reveal feature in the record company').toBe(403)
      expect(await readErrorCode(otherCompany)).toBe('ACCESS_SCOPE_FIELD_REVEAL_DENIED')
      const withoutFeature = await reveal(tenant, plain.token, dealA, 'value_amount')
      expect(withoutFeature.status(), 'no reveal feature at all').toBe(403)
      const unreadable = await reveal(tenant, homeOnly.token, dealB, 'value_amount')
      expect(unreadable.status(), `a record outside the caller reach: ${await unreadable.text()}`).toBe(404)
      const missing = await reveal(tenant, holder.token, '00000000-0000-4000-8000-000000000000', 'value_amount')
      expect(missing.status()).toBe(404)
      const derived = await reveal(tenant, holder.token, dealA, 'weighted_value')
      expect(derived.status(), 'a derived field cannot be revealed').toBe(422)
      expect(await readErrorCode(derived)).toBe('ACCESS_SCOPE_FIELD_NOT_REVEALABLE')
      const unprotected = await reveal(tenant, holder.token, dealA, 'title')
      expect(unprotected.status()).toBe(422)

      const auditQuery = new URLSearchParams({ resourceKind: 'access_scopes.field_reveal', resourceId: dealA, organizationId: home, pageSize: '50' })
      await expect.poll(async () => {
        const response = await tenant.call('GET', `/api/audit_logs/audit-logs/actions?${auditQuery}`, undefined, tenant.admin.token, ALL)
        const body = await readJsonSafe<{ items?: ActionItem[] }>(response)
        return (body?.items ?? [])
          .filter((item) => item.commandId === 'access_scopes.field.revealed' && item.actorUserId === holder.id)
          .map((item) => String(item.context?.field ?? ''))
          .sort(compareCodeUnits)
      }, { message: 'each reveal writes one audit entry', timeout: 30_000 }).toEqual(['description', 'value_amount'])
      const auditResponse = await tenant.call('GET', `/api/audit_logs/audit-logs/actions?${auditQuery}`, undefined, tenant.admin.token, ALL)
      const auditText = await auditResponse.text()
      expect(auditText, 'the audit entry never carries the value').not.toContain('1250')
      expect(auditText).not.toContain(secret)
    } finally {
      await clearFieldPolicies(tenant)
      await tenant.cleanup()
    }
  })

  test('the reveal endpoint is rate limited per user', async ({ request }) => {
    test.skip(
      process.env.OM_TEST_RATE_LIMIT_MODE !== 'enabled',
      'Rate limits are off in the integration environment unless the app and Playwright run with OM_TEST_RATE_LIMIT_MODE=enabled (as TC-AI-MCP-RATE-LIMIT-018); the limiter call is unit-tested in fieldRevealRoute.test.ts',
    )
    test.setTimeout(120_000)
    const tenant = await RelationshipTenant.create(request, 'field-reveal-limit')
    try {
      const burst = await tenant.user('burst', [...SELLER_FEATURES, revealFeature('value_amount')], null)
      await setFieldPolicy(tenant, 'value_amount', 'read_only')
      const deal = await tenant.deal('reveal burst', null, { valueAmount: 10, valueCurrency: 'USD' })
      const statuses: number[] = []
      for (let attempt = 0; attempt <= REVEAL_RATE_LIMIT_POINTS; attempt += 1) {
        statuses.push((await reveal(tenant, burst.token, deal, 'value_amount')).status())
        if (statuses[statuses.length - 1] === 429) break
      }
      expect(statuses[0]).toBe(200)
      expect(statuses, `more than ${REVEAL_RATE_LIMIT_POINTS} reveals a minute are refused`).toContain(429)
    } finally {
      await clearFieldPolicies(tenant)
      await tenant.cleanup()
    }
  })
})
