import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { apiFetch } from '@open-mercato/ui/backend/utils/api'
import {
  createContactPoint, deleteContactPoint, listContactPoints, listContactPointTypeOptions, reconcileContactPoints,
  updateContactPoint, type ContactPointItem, type ContactPointKind,
} from '../contactPointsApi'
import {
  classifyContactPointError, contactPointGuardContext, decideContactPointParentChange, effectivePrimaryKey, resolveContactPointProfileUpdate,
  shouldFastForwardDraft, type ContactPointParentChange,
} from '../contactPointsFlow'

jest.mock('@open-mercato/ui/backend/utils/api', () => ({ apiFetch: jest.fn() }))

const rowVersion = '2026-10-22T09:00:00.001Z'
const parentVersion = '2026-10-22T10:00:00.001Z'
const nextVersion = '2026-10-22T11:00:00.001Z'
const row: ContactPointItem = {
  id: 'point-id', entityId: 'company-id', kind: 'email', type: 'removed-token', typeEntry: null,
  value: 'Admin@Example.com', normalizedValue: 'admin@example.com', normalizationState: 'valid',
  isPrimary: true, deliveryStatus: 'unknown', deliveryStatusAt: null, createdAt: rowVersion, updatedAt: rowVersion, deletedAt: null,
}

describe('contact point requests', () => {
  const fetchMock = jest.mocked(apiFetch)
  beforeEach(() => {
    fetchMock.mockReset()
    fetchMock.mockImplementation(async () => new Response('{}'))
  })

  it('passes parent, page, both row filters and cancellation to the list route', async () => {
    const signal = new AbortController().signal
    await listContactPoints({ entityId: row.entityId, page: 3, id: row.id, kind: row.kind, signal })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/customers/contact-points?entityId=company-id&page=3&id=point-id&kind=email', { signal },
    )
    await listContactPoints({ entityId: row.entityId })
    expect(fetchMock.mock.lastCall?.[0]).toBe('/api/customers/contact-points?entityId=company-id')
  })

  it('encodes the type search, preserves pagination and passes the response through', async () => {
    const options = { items: [], total: 0, page: 2, pageSize: 50 }
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(options)))
    await expect(listContactPointTypeOptions({ entityId: row.entityId, q: 'a+b & c', page: 2 })).resolves.toEqual(options)
    expect(fetchMock.mock.lastCall?.[0]).toBe('/api/customers/contact-points/type-options?entityId=company-id&q=a%2Bb+%26+c&page=2')
  })

  it('reconciles only the requested kinds and creates with the latest parent version', async () => {
    await reconcileContactPoints(row.entityId, ['email'])
    expect(fetchMock.mock.lastCall?.[0]).toBe('/api/customers/contact-points/reconcile')
    expect(JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body))).toEqual({ entityId: row.entityId, kinds: ['email'] })
    await createContactPoint(row.entityId, nextVersion, row)
    expect(JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body))).toEqual({
      entityId: row.entityId, entityUpdatedAt: nextVersion, kind: row.kind, type: row.type, value: row.value, isPrimary: true,
    })
    expect(new Headers(fetchMock.mock.lastCall?.[1]?.headers).has(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(false)
  })

  it('locks the loaded row while updating only changed fields, including false and null', async () => {
    await updateContactPoint(row, parentVersion, { ...row, value: 'new@example.com' })
    const update = fetchMock.mock.lastCall?.[1]
    expect(update?.method).toBe('PUT')
    expect(new Headers(update?.headers).get(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(rowVersion)
    expect(JSON.parse(String(update?.body))).toEqual({ id: row.id, entityUpdatedAt: parentVersion, value: 'new@example.com' })
    await updateContactPoint(row, parentVersion, { type: null, isPrimary: false })
    expect(JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body))).toEqual({
      id: row.id, entityUpdatedAt: parentVersion, type: null, isPrimary: false,
    })
  })

  it('locks the row and uses only the query string on DELETE', async () => {
    await deleteContactPoint(row, nextVersion)
    const [url, init] = fetchMock.mock.lastCall!
    const query = new URL(String(url), 'https://example.test').searchParams
    expect(Object.fromEntries(query)).toEqual({ id: row.id, entityUpdatedAt: nextVersion })
    expect(init?.method).toBe('DELETE')
    expect(init?.body).toBeUndefined()
    expect(new Headers(init?.headers).get(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(rowVersion)
  })

  it('preserves the guard status, body and message for the conflict surface and flash', async () => {
    const body = { error: 'Another editor holds the lock', code: 'record_locked', lock: { id: 'lock-id' } }
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 423 }))
    await expect(deleteContactPoint(row, parentVersion)).rejects.toMatchObject({ status: 423, body, message: body.error })
  })
})

describe('effective primary identity', () => {
  it.each([
    ['email', '  ADMIN@example.com ', 'admin@example.com'],
    ['phone', '+48 600 100 200', '+48600100200'],
  ] as const)('compares a pending %s with its materialized identity', (kind, pendingValue, normalizedValue) => {
    const pending = { id: null, kind, value: pendingValue, pending: true } as const
    const stored = { ...row, kind, value: normalizedValue, normalizedValue, pending: false } as const
    expect(effectivePrimaryKey(kind, pending)).toBe(effectivePrimaryKey(kind, stored))
    expect(effectivePrimaryKey(kind, stored)).toBe(normalizedValue)
  })

  it('compares legacy values after trimming, preserves case, and keeps missing primaries distinct', () => {
    const pending = { id: null, kind: 'phone', value: ' Front Desk ', pending: true } as const
    const stored = { ...row, kind: 'phone', normalizedValue: null, normalizationState: 'legacy_unparsed', pending: false } as const
    expect(effectivePrimaryKey('phone', pending)).toBe(effectivePrimaryKey('phone', { ...stored, value: 'Front Desk' }))
    expect(effectivePrimaryKey('phone', pending)).not.toBe(effectivePrimaryKey('phone', { ...stored, value: 'front desk' }))
    expect(effectivePrimaryKey('phone', null)).toBeNull()
    expect(effectivePrimaryKey('phone', pending)).not.toBeNull()
  })
})

describe('contact point error handling', () => {
  it.each([
    [409, 'optimistic_lock_conflict', 'record-conflict'],
    [409, 'record_lock_conflict', 'record-conflict'],
    [409, 'CONTACT_POINT_TARGET_MISMATCH', 'target-mismatch'],
    [409, 'CONTACT_POINT_DUPLICATE', 'duplicate'],
    [422, 'CONTACT_POINT_LIMIT', 'limit'],
    [404, undefined, 'not-found'],
    [500, 'CONTACT_POINT_UNREADABLE', 'unreadable'],
    [503, 'ENCRYPTION_UNAVAILABLE', 'unavailable'],
    [503, undefined, 'unavailable'],
    [423, 'record_locked', 'guard'],
    [422, undefined, 'guard'],
    [409, 'CUSTOM_GUARD', 'guard'],
    [500, 'CONTACT_POINT_PRIMARY_INVARIANT', 'unknown'],
  ])('classifies %s %s as %s', (status, code, type) => {
    expect(classifyContactPointError({ status, body: { code } })).toEqual({ type })
  })

  it.each(['email', 'phone'])('extracts the required kind for %s reconciliation', (kind) => {
    expect(classifyContactPointError({ status: 409, body: { code: 'CONTACT_POINT_RECONCILIATION_REQUIRED', kind } }))
      .toEqual({ type: 'reconciliation-required', kind })
  })

  it('returns field messages for 422 and uses the guard path for an unusable payload', () => {
    const fieldErrors = { value: 'Invalid address', type: 'Invalid type' }
    expect(classifyContactPointError({ status: 422, body: { fieldErrors } })).toEqual({ type: 'field-errors', fieldErrors })
    expect(classifyContactPointError({ status: 422, body: { fieldErrors: { value: null } } })).toEqual({ type: 'guard' })
    expect(classifyContactPointError({ status: 409, body: { code: 'CONTACT_POINT_RECONCILIATION_REQUIRED', kind: 'fax' } }))
      .toEqual({ type: 'guard' })
    expect(classifyContactPointError(new Error('Network failed'))).toEqual({ type: 'unknown' })
  })
})

describe('profile draft and parent versions', () => {
  const formProjection = { email: 'Sales@example.com', phone: '+48 600 100 200' }
  const draft = { formVersion: parentVersion, formProjection }
  const reconcile = {
    source: 'reconcile', previousEntityUpdatedAt: parentVersion, entityUpdatedAt: nextVersion, projection: formProjection,
  } as const
  const write = { source: 'write' as const, entityUpdatedAt: nextVersion, projectionChanged: [] as ContactPointKind[] }

  it('reloads a clean form for a different version returned by either operation', () => {
    expect(decideContactPointParentChange({ ...draft, dirty: false, change: write })).toBe('reload')
    expect(decideContactPointParentChange({ ...draft, dirty: false, change: reconcile })).toBe('reload')
    expect(decideContactPointParentChange({ ...draft, dirty: false, change: { ...write, entityUpdatedAt: parentVersion } })).toBe('none')
  })

  it('preserves a dirty draft and reports only a change to the primary projection', () => {
    expect(decideContactPointParentChange({ ...draft, dirty: true, change: write })).toBe('none')
    expect(decideContactPointParentChange({ ...draft, dirty: true, change: { ...write, projectionChanged: ['email'] } })).toBe('notice')
  })

  it('advances a matching dirty draft after reconciliation, leaving an already current version alone', () => {
    expect(shouldFastForwardDraft({ ...draft, response: reconcile })).toBe(true)
    expect(shouldFastForwardDraft({ ...draft, response: { ...reconcile, entityUpdatedAt: parentVersion } })).toBe(false)
    expect(decideContactPointParentChange({ ...draft, dirty: true, change: reconcile })).toBe('advance')
    expect(decideContactPointParentChange({ ...draft, dirty: true, change: { ...reconcile, entityUpdatedAt: parentVersion } })).toBe('none')
  })

  it.each([
    { ...draft, formVersion: rowVersion },
    { ...draft, formVersion: null },
    { ...draft, formProjection: { ...formProjection, email: 'sales@example.com' } },
    { ...draft, formProjection: { ...formProjection, phone: '+48600100200' } },
    { ...draft, formProjection: { ...formProjection, phone: null } },
  ])('keeps the original version after an intervening profile or raw projection edit', (snapshot) => {
    expect(shouldFastForwardDraft({ ...snapshot, response: reconcile })).toBe(false)
    expect(decideContactPointParentChange({ ...snapshot, dirty: true, change: reconcile })).toBe('none')
  })
})

describe.each(['people', 'companies'])('%s profile saves after contact point changes', (resource) => {
  const entityId = 'customer-id'
  const record = Object.freeze({ id: entityId, primaryEmail: 'Sales@example.com', primaryPhone: null })
  const values = { id: entityId, displayName: 'Unsaved name', primaryEmail: 'Draft@example.com' }
  const projection = { email: record.primaryEmail, phone: record.primaryPhone }

  it.each([
    { email: projection.email, expectedVersion: nextVersion },
    { email: 'sales@example.com', expectedVersion: parentVersion },
  ])('submits the draft with the appropriate version after reconciling $email', async ({ email, expectedVersion }) => {
    const original = Object.freeze({ id: entityId, record, version: parentVersion, dirty: true })
    const update = resolveContactPointProfileUpdate({
      source: 'reconcile', previousEntityUpdatedAt: parentVersion, entityUpdatedAt: nextVersion, projection: { ...projection, email },
    }, entityId, original)
    const form = update.action === 'advance' ? update.form : original
    expect(form.record).toBe(record)
    if (expectedVersion === nextVersion) {
      expect(update).toMatchObject({ action: 'advance', reconciledVersion: { record, token: expectedVersion } })
    } else {
      expect(update).toEqual({ action: 'none' })
    }
    const fetch = jest.mocked(apiFetch)
    fetch.mockResolvedValueOnce(new Response('{}'))
    await withScopedApiRequestHeaders(buildOptimisticLockHeader(form.version), () => updateCrud(`customers/${resource}`, values))
    expect(fetch).toHaveBeenLastCalledWith(`/api/customers/${resource}`, expect.objectContaining({
      body: JSON.stringify(values),
      headers: expect.objectContaining({ [OPTIMISTIC_LOCK_HEADER_NAME]: expectedVersion }),
    }))
  })

  it('keeps edits started while a clean profile reload is in flight', () => {
    const form = { id: entityId, record, version: parentVersion, dirty: false }
    const write: ContactPointParentChange = { source: 'write', entityUpdatedAt: nextVersion, projectionChanged: ['email'] }
    expect(resolveContactPointProfileUpdate(write, entityId, form)).toEqual({ action: 'reload' })
    expect(resolveContactPointProfileUpdate(write, entityId, { ...form, dirty: true })).toEqual({ action: 'notice', entityId })
    expect(form.version).toBe(parentVersion)
  })
})

describe('contact-point guard targets on the profile page', () => {
  const parent = { resourceKind: 'customers.person', resourceId: 'p', formId: 'profile', personId: 'p', retryLastMutation: jest.fn() }
  it.each([
    ['create', 'create', 'customers.contact_point', undefined],
    ['update', 'update', 'customers.contact_point', 'point'],
    ['make-primary', 'update', 'customers.contact_point', 'point'],
    ['delete', 'delete', 'customers.contact_point', 'point'],
    ['reconcile', 'update', 'customers.contact_point_reconcile', 'p'],
  ])('binds %s to its own resource as the server operation and preserves the page retry handler', (operation, serverOperation, resourceKind, resourceId) => {
    const context = { ...parent, ...contactPointGuardContext({ operation, entityId: 'p', resourceKind, resourceId }) }
    expect(context).toMatchObject({
      resourceKind, resourceId, operation: serverOperation, personId: undefined, retryLastMutation: parent.retryLastMutation,
    })
    expect(context.formId).not.toBe(parent.formId)
  })
  it('retains the profile context for its own operations', () => {
    expect(contactPointGuardContext({ operation: 'deletePerson' })).toBeUndefined()
  })
})
