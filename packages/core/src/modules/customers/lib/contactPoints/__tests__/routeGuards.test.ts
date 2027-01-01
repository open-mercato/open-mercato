import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { contactPointCreateRequestSchema, contactPointDeleteQuerySchema, contactPointUpdateRequestSchema } from '../../../data/validators'
import { bindReconcileTarget } from '../routeExecution'
import { runContactPointGuardPass, runReconcileGuardPass } from '../routeGuards'

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({ runRouteMutationGuards: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({ translate: (key: string) => key }) }))

const entityId = '10455dce-f8d0-4087-afae-3621ec4c2b85'
const id = 'c0d553ae-dd8a-4a56-a597-ed215a49cf19'
const container = {} as AwilixContainer
const auth = { userId: 'user', tenantId: 'tenant', organizationId: 'B' }
const guard = jest.mocked(runRouteMutationGuards)
const runAfterSuccess = jest.fn()
const req = new Request('https://localhost/api/customers/contact-points', {
  method: 'PUT', headers: { 'x-om-ext-optimistic-lock-expected-updated-at': 'old', 'x-record-lock': 'retained' },
})
const mismatch = { status: 409, body: { code: 'CONTACT_POINT_TARGET_MISMATCH' } }
const options = { container, req, auth }
const mutation = {
  ...options, operation: 'update' as const, resourceId: id,
  payload: contactPointUpdateRequestSchema.parse({ id, isPrimary: true }), reparse: contactPointUpdateRequestSchema.parse,
}
const reconcile = { ...options, entityId, parentId: entityId, kinds: ['email', 'phone'] as const }

beforeEach(() => {
  jest.clearAllMocks()
  guard.mockResolvedValue({ ok: true, runAfterSuccess })
})

it('passes the original request once for a promotion and accepts a strictly reparsed value', async () => {
  guard.mockResolvedValueOnce({ ok: true, modifiedPayload: { id, isPrimary: true, value: 'altered' }, runAfterSuccess })
  const pass = await runContactPointGuardPass(mutation)
  expect(pass).toEqual({ ok: true, input: { id, isPrimary: true, value: 'altered' }, guarded: { operation: 'update', id }, runAfterSuccess })
  expect(guard).toHaveBeenCalledTimes(1)
  expect(guard.mock.calls[0][0].req).toBe(req)
  expect(guard).toHaveBeenCalledWith({
    ...options, input: { resourceKind: 'customers.contact_point', operation: 'update', resourceId: id, mutationPayload: mutation.payload },
  })
  expect(runAfterSuccess).not.toHaveBeenCalled()
})

it('passes null for a create resource and preserves the after-success callback for the created ID', async () => {
  const payload = contactPointCreateRequestSchema.parse({ entityId, kind: 'email', value: 'test@example.com' })
  const pass = await runContactPointGuardPass({ ...options, operation: 'create', payload, resourceId: null, reparse: contactPointCreateRequestSchema.parse })
  expect(guard.mock.calls[0][0].input).toEqual({ resourceKind: 'customers.contact_point', operation: 'create', resourceId: null, mutationPayload: payload })
  expect(pass).toMatchObject({ ok: true, guarded: { operation: 'create', entityId, kind: 'email' } })
  if (!pass.ok) throw new Error('[internal] Expected allowed guard')
  await pass.runAfterSuccess(id)
  expect(runAfterSuccess).toHaveBeenCalledWith(id)
})

it('uses the parsed delete query as its mutation payload', async () => {
  const payload = { id, entityUpdatedAt: '2026-10-10T00:00:00.000Z' }
  await runContactPointGuardPass({ ...options, operation: 'delete', resourceId: id, payload, reparse: contactPointDeleteQuerySchema.parse })
  expect(guard.mock.calls[0][0].input).toEqual({ resourceKind: 'customers.contact_point', operation: 'delete', resourceId: id, mutationPayload: payload })
})

it('preserves blocked responses, including the guard’s own status, body and headers', async () => {
  const response = Response.json({ code: 'record_locked' }, { status: 423, headers: { 'retry-after': '5' } })
  guard.mockResolvedValue({ ok: false, errorBody: {}, errorStatus: 423, response })
  const pass = await runContactPointGuardPass(mutation)
  const reconcilePass = await runReconcileGuardPass(reconcile)
  for (const result of [pass, reconcilePass]) {
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.response).toBe(response)
  }
  expect(runAfterSuccess).not.toHaveBeenCalled()
})

it('rejects retargeting on every operation and fails strict schema parsing for unsupported fields', async () => {
  for (const operation of ['update', 'delete'] as const) {
    guard.mockResolvedValueOnce({ ok: true, modifiedPayload: { id: entityId }, runAfterSuccess })
    await expect(runContactPointGuardPass({ ...mutation, operation })).rejects.toMatchObject(mismatch)
  }
  const payload = contactPointCreateRequestSchema.parse({ entityId, kind: 'email', value: 'a@b.test' })
  for (const changed of [{ entityId: id }, { kind: 'phone' }]) {
    guard.mockResolvedValueOnce({ ok: true, modifiedPayload: { ...payload, ...changed }, runAfterSuccess })
    await expect(runContactPointGuardPass({
      ...options, operation: 'create', resourceId: null, payload, reparse: contactPointCreateRequestSchema.parse,
    })).rejects.toMatchObject(mismatch)
  }
  guard.mockResolvedValueOnce({ ok: true, modifiedPayload: { id, unknownField: true }, runAfterSuccess })
  await expect(runContactPointGuardPass(mutation)).rejects.toBeInstanceOf(z.ZodError)
})

it('guards the reconciliation record once, permits narrowing and defaults to both kinds', async () => {
  guard.mockResolvedValueOnce({ ok: true, modifiedPayload: { entityId, kinds: ['email'] }, runAfterSuccess })
  const pass = await runReconcileGuardPass({ ...reconcile, kinds: undefined })
  expect(pass).toEqual({ ok: true, input: { entityId, kinds: ['email'] }, guardedKinds: ['email'], runAfterSuccess })
  expect(guard).toHaveBeenCalledTimes(1)
  expect(guard).toHaveBeenCalledWith({
    ...options, input: { resourceKind: 'customers.contact_point_reconcile', operation: 'update', resourceId: entityId, mutationPayload: { entityId, kinds: ['email', 'phone'] } },
  })
})

it('binds the transaction to the narrowed kinds the guard approved', async () => {
  guard.mockResolvedValueOnce({ ok: true, modifiedPayload: { entityId, kinds: ['email'] }, runAfterSuccess })
  const pass = await runReconcileGuardPass(reconcile)
  if (!pass.ok) throw new Error('[internal] Expected allowed guard')
  let active = false
  const em = {
    isInTransaction: () => active,
    begin: async () => { active = true },
    flush: async () => undefined,
    commit: async () => { active = false },
    rollback: async () => { active = false },
  } as unknown as EntityManager
  await withAtomicFlush(em, [async () => {
    const transactionLifetime = getTransactionLifetime(em)
    if (!transactionLifetime) throw new Error('[internal] Expected a transaction lifetime')
    const binding = bindReconcileTarget({ em, transactionLifetime, entityId, guardedKinds: pass.guardedKinds })
    await binding(em, { entityId, kinds: ['email'] })
    await expect(binding(em, { entityId, kinds: ['email', 'phone'] })).rejects.toMatchObject(mismatch)
  }], { transaction: true })
})

it('rejects a widened, empty, or retargeted reconciliation and reparses unsupported payload shapes', async () => {
  for (const changed of [{ kinds: ['email', 'phone'] }, { kinds: [] }, { entityId: id }]) {
    guard.mockResolvedValueOnce({ ok: true, modifiedPayload: { entityId, kinds: ['email'], ...changed }, runAfterSuccess })
    await expect(runReconcileGuardPass({ ...reconcile, kinds: ['email'] })).rejects.toMatchObject(mismatch)
  }
  for (const changed of [{ kinds: ['email', 'email'] }, { kinds: ['fax'] }, { entityUpdatedAt: 'extra' }]) {
    guard.mockResolvedValueOnce({ ok: true, modifiedPayload: { entityId, ...changed }, runAfterSuccess })
    await expect(runReconcileGuardPass(reconcile)).rejects.toBeInstanceOf(z.ZodError)
  }
})
