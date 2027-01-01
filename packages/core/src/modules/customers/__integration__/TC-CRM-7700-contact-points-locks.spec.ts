import type { APIResponse } from '@playwright/test'
import { z } from 'zod'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { expectOperation } from '@open-mercato/core/helpers/integration/undoHarness'
import { contactPointUpdateResponseSchema } from '../lib/contactPoints/responseSchemas'
import { clearEmail, contactPath, email, expect, parentPath, test, versionHeaders, type ContactFixtures } from './helpers/contactPoints'

export const integrationMeta = {
  dependsOnModules: ['customers', 'auth', 'notifications'],
  optionalModules: ['record_locks'],
}

const pointKind = 'customers.contact_point'
const settingsPath = '/api/record_locks/settings'
const settingsResponse = z.object({
  settings: z.object({ enabled: z.boolean() }).passthrough(),
  updatedAt: z.string().nullable().optional(),
})
const incomingType = 'record_locks.incoming_changes.available'
const editorFeatures = [
  'customers.people.view', 'customers.people.manage', 'customers.companies.view', 'customers.companies.manage',
  'record_locks.view', 'record_locks.override_incoming',
]
type Strategy = 'optimistic' | 'pessimistic'
type ResourceKind = typeof pointKind | 'customers.person' | 'customers.company'
type Lock = { resourceKind: ResourceKind; resourceId: string; token: string; baseLogId: string | null }

async function enableLocks(cp: ContactFixtures, strategy: Strategy) {
  const token = cp.superToken
  const response = await apiRequest(cp.request, 'GET', settingsPath, { token })
  test.skip(response.status() === 404, `Record locks module is not enabled: GET ${settingsPath} returned 404`)
  expect(response.status()).toBe(200)
  const { settings, updatedAt } = settingsResponse.parse(await readJsonSafe(response))
  const enabled = await apiRequest(cp.request, 'POST', settingsPath, {
    token, headers: versionHeaders(updatedAt ?? undefined),
    data: {
      ...settings, enabled: true, strategy, allowIncomingOverride: true, notifyOnConflict: true,
      enabledResources: [pointKind, 'customers.person', 'customers.company'],
    },
  })
  expect(enabled.status()).toBe(200)
  let enabledVersion: string | undefined
  cp.defer(async () => {
    const restored = await apiRequest(cp.request, 'POST', settingsPath, {
      token, data: settings, headers: versionHeaders(enabledVersion),
    })
    expect(restored.status()).toBe(200)
    expect(settingsResponse.parse(await readJsonSafe(restored)).settings).toEqual(settings)
  })
  enabledVersion = settingsResponse.parse(await readJsonSafe(enabled)).updatedAt ?? undefined
  const editor = await cp.user(editorFeatures)
  const holder = await cp.user(editorFeatures)
  return { editor, holder }
}

async function acquire(cp: ContactFixtures, actorToken: string, resourceKind: ResourceKind, resourceId: string): Promise<Lock> {
  const resource = { resourceKind, resourceId }
  const response = await apiRequest(cp.request, 'POST', '/api/record_locks/acquire', { token: actorToken, data: resource })
  expect(response.status()).toBe(200)
  const body = z.object({
    lock: z.object({ token: z.string().min(1) }), latestActionLogId: z.string().uuid().nullable(),
    acquired: z.boolean(), resourceEnabled: z.boolean(),
  }).parse(await readJsonSafe(response))
  const lock = { ...resource, token: body.lock.token, baseLogId: body.latestActionLogId }
  cp.defer(async () => {
    const release = await apiRequest(cp.request, 'POST', '/api/record_locks/release', {
      token: actorToken, data: { ...resource, token: lock.token, reason: 'cancelled' },
    })
    expect(release.status()).toBe(200)
    expect(await readJsonSafe(release)).toMatchObject({ ok: true })
  })
  expect(body.resourceEnabled).toBe(true)
  expect(body.acquired).toBe(true)
  return lock
}

function lockHeaders(lock: Lock, version: string, conflictId?: string) {
  return {
    ...versionHeaders(version),
    'x-om-record-lock-kind': lock.resourceKind,
    'x-om-record-lock-resource-id': lock.resourceId,
    'x-om-record-lock-token': lock.token,
    ...(lock.baseLogId && { 'x-om-record-lock-base-log-id': lock.baseLogId }),
    'x-om-record-lock-resolution': conflictId ? 'accept_mine' : 'normal',
    ...(conflictId && { 'x-om-record-lock-conflict-id': conflictId }),
  }
}

async function put(cp: ContactFixtures, token: string, path: string, data: Record<string, unknown>, headers: Record<string, string>) {
  return apiRequest(cp.request, 'PUT', path, { token, data, headers, retryTransport: false })
}

async function savedPoint(response: APIResponse) {
  expect(response.status()).toBe(200)
  const saved = contactPointUpdateResponseSchema.parse(await readJsonSafe(response))
  const operation = expectOperation(response, 'contact point update')
  expect(operation).toMatchObject({ commandId: 'customers.contact_points.update', resourceKind: pointKind, resourceId: saved.item.id })
  return saved
}

async function readConflict(response: APIResponse, lock: Lock) {
  expect(response.status()).toBe(409)
  const { conflict } = z.object({
    code: z.literal('record_lock_conflict'),
    conflict: z.object({ id: z.string().uuid(), resourceKind: z.string(), resourceId: z.string(), baseActionLogId: z.string().uuid() }),
  }).parse(await readJsonSafe(response))
  expect(conflict).toMatchObject({ resourceKind: lock.resourceKind, resourceId: lock.resourceId, baseActionLogId: lock.baseLogId })
  return conflict.id
}

async function expectVersionConflict(response: APIResponse, expectedUpdatedAt: string, currentUpdatedAt: string) {
  expect(response.status()).toBe(409)
  expect(await readJsonSafe(response)).toMatchObject({ code: 'optimistic_lock_conflict', expectedUpdatedAt, currentUpdatedAt })
}

async function expectLocked(response: APIResponse, lock: Lock) {
  expect(response.status()).toBe(423)
  expect(await readJsonSafe(response)).toMatchObject({
    code: 'record_locked', lock: { resourceKind: lock.resourceKind, resourceId: lock.resourceId },
  })
  expect(response.headers()['x-om-operation']).toBeUndefined()
}

async function expectActiveLock(cp: ContactFixtures, token: string, lock: Lock) {
  const response = await apiRequest(cp.request, 'POST', '/api/record_locks/heartbeat', {
    token, data: { resourceId: lock.resourceId, resourceKind: lock.resourceKind, token: lock.token },
  })
  expect(response.status()).toBe(200)
  expect(await readJsonSafe(response)).toMatchObject({ ok: true, expiresAt: expect.any(String) })
}

async function expectNoIncomingChanges(cp: ContactFixtures, token: string) {
  await drainIntegrationQueue('events')
  const response = await apiRequest(cp.request, 'GET', `/api/notifications?type=${incomingType}&pageSize=100`, { token })
  expect(response.status()).toBe(200)
  expect(await readJsonSafe(response)).toMatchObject({ items: [], total: 0 })
}

test.describe('TC-CRM-7700 contact point record locks', () => {
  test.describe.configure({ mode: 'default' })
  test.beforeEach(() => test.slow())

  test('pessimistic locking rejects another editor and accepts the holder’s edit', async ({ cp }) => {
    const { editor, holder } = await enableLocks(cp, 'pessimistic')
    const parentId = await cp.parent('person')
    const point = (await cp.add(parentId, email())).item
    const lock = await acquire(cp, holder.token, pointKind, point.id)
    const before = await cp.list(parentId)
    const data = { id: point.id, value: email('edit') }

    const blocked = await put(cp, editor.token, contactPath, data, versionHeaders(point.updatedAt))
    await expectLocked(blocked, lock)
    expect(await cp.list(parentId)).toEqual(before)

    const result = await savedPoint(await put(cp, holder.token, contactPath, data, lockHeaders(lock, point.updatedAt)))
    expect(result.item).toMatchObject(data)
    expect((await cp.list(parentId)).items).toEqual([result.item])
  })

  for (const interveningWrite of [false, true]) {
    const title = interveningWrite
      ? 'an intervening edit after the conflict blocks the first Keep my changes retry'
      : 'a fresh child header exposes the record conflict, and only the verified stale retry saves'
    test(title, async ({ cp }) => {
      const { editor, holder } = await enableLocks(cp, 'optimistic')
      const parentId = await cp.parent('person')
      const point = (await cp.add(parentId, email())).item
      const lock = await acquire(cp, holder.token, pointKind, point.id)
      expect(lock.baseLogId).toBeTruthy()

      const incoming = await savedPoint(await put(cp, editor.token, contactPath, {
        id: point.id, value: email('incoming'),
      }, versionHeaders(point.updatedAt)))
      expect(incoming.item.updatedAt).not.toBe(point.updatedAt)
      const mine = { id: point.id, value: email('mine') }
      const stale = await put(cp, holder.token, contactPath, mine, lockHeaders(lock, point.updatedAt))
      await expectVersionConflict(stale, point.updatedAt, incoming.item.updatedAt)
      const conflicting = await put(cp, holder.token, contactPath, mine, lockHeaders(lock, incoming.item.updatedAt))
      const conflictId = await readConflict(conflicting, lock)
      const retryHeaders = lockHeaders(lock, point.updatedAt, conflictId)
      if (interveningWrite) {
        const newer = await savedPoint(await put(cp, editor.token, contactPath, {
          id: point.id, value: email('before-resolution'),
        }, versionHeaders(incoming.item.updatedAt)))
        await expectVersionConflict(await put(cp, holder.token, contactPath, mine, retryHeaders), point.updatedAt, newer.item.updatedAt)
        expect((await cp.list(parentId)).items).toEqual([newer.item])
        return
      }
      const kept = await savedPoint(await put(cp, holder.token, contactPath, mine, retryHeaders))
      expect(kept.item).toMatchObject(mine)

      const later = await savedPoint(await put(cp, editor.token, contactPath, {
        id: point.id, value: email('subsequent'),
      }, versionHeaders(kept.item.updatedAt)))
      const replay = await put(cp, holder.token, contactPath, mine, retryHeaders)
      await expectVersionConflict(replay, point.updatedAt, later.item.updatedAt)
      expect((await cp.list(parentId)).items).toEqual([later.item])
    })
  }

  test('two optimistic holders can edit when neither has changed the row since acquisition', async ({ cp }) => {
    const { editor, holder } = await enableLocks(cp, 'optimistic')
    const parentId = await cp.parent('person')
    const point = (await cp.add(parentId, email())).item
    const other = await acquire(cp, editor.token, pointKind, point.id)
    const lock = await acquire(cp, holder.token, pointKind, point.id)
    expect(lock.baseLogId).toBeTruthy()
    expect(lock.baseLogId).toBe(other.baseLogId)
    const mine = { id: point.id, value: email('presence') }
    const kept = await savedPoint(await put(cp, holder.token, contactPath, mine, lockHeaders(lock, point.updatedAt)))
    expect(kept.item).toMatchObject(mine)
    expect((await cp.list(parentId)).items).toEqual([kept.item])
    await expectActiveLock(cp, editor.token, other)
  })

  for (const kind of ['person', 'company'] as const) {
    test(`Keep my changes on a ${kind} profile saves the bridged primary email with the loaded version`, async ({ cp }) => {
      const { editor, holder } = await enableLocks(cp, 'optimistic')
      const parentId = await cp.parent(kind, { primaryEmail: email('original') })
      const before = await cp.list(parentId)
      const lock = await acquire(cp, holder.token, `customers.${kind}`, parentId)
      expect(lock.baseLogId).toBeTruthy()
      const path = parentPath(kind)
      const incomingEmail = email('incoming')
      const incoming = await put(cp, editor.token, path, { id: parentId, primaryEmail: incomingEmail }, versionHeaders(before.entityUpdatedAt))
      expect(incoming.status()).toBe(200)
      expectOperation(incoming, `${kind} incoming profile update`)
      const current = await cp.list(parentId)
      expect(current.primaries.email).toMatchObject({ pending: false, value: incomingEmail })
      expect(current.entityUpdatedAt).not.toBe(before.entityUpdatedAt)

      const mine = { id: parentId, primaryEmail: email('mine') }
      const conflicting = await put(cp, holder.token, path, mine, lockHeaders(lock, current.entityUpdatedAt))
      const conflictId = await readConflict(conflicting, lock)
      const saved = await put(cp, holder.token, path, mine, lockHeaders(lock, before.entityUpdatedAt, conflictId))
      expect(saved.status()).toBe(200)
      expectOperation(saved, `${kind} resolved profile update`)
      const after = await cp.list(parentId)
      expect(after.reconciliation.email).toBe('reconciled')
      expect(after.primaries.email).toMatchObject({ pending: false, id: before.primaries.email?.id, value: mine.primaryEmail })
      const detail = await cp.call('GET', `${path}/${parentId}`)
      expect(detail.status()).toBe(200)
      expect(await readJsonSafe(detail)).toMatchObject({ [kind]: { id: parentId, primaryEmail: mine.primaryEmail } })
    })
  }

  test('a locked primary blocks a legacy company profile update atomically', async ({ cp }) => {
    const { editor, holder } = await enableLocks(cp, 'pessimistic')
    const parentId = await cp.parent('company', { primaryEmail: email('original') })
    const before = await cp.list(parentId)
    const lock = await acquire(cp, holder.token, pointKind, before.items[0].id)
    const blocked = await put(cp, editor.token, parentPath('company'), {
      id: parentId, primaryEmail: email('replacement'),
    }, versionHeaders(before.entityUpdatedAt))
    await expectLocked(blocked, lock)
    expect(await cp.list(parentId)).toEqual(before)
    await expectActiveLock(cp, holder.token, lock)
  })

  test('a successful promotion releases all three locks owned by the editor', async ({ cp }) => {
    const { editor, holder } = await enableLocks(cp, 'pessimistic')
    const parentId = await cp.parent('person')
    const former = (await cp.add(parentId, email('former'), { isPrimary: true })).item
    const next = (await cp.add(parentId, email('next'))).item
    const before = await cp.list(parentId)
    await acquire(cp, editor.token, 'customers.person', parentId)
    await acquire(cp, editor.token, pointKind, former.id)
    const targetLock = await acquire(cp, editor.token, pointKind, next.id)

    const result = await savedPoint(await put(cp, editor.token, contactPath, {
      id: next.id, isPrimary: true, entityUpdatedAt: before.entityUpdatedAt,
    }, lockHeaders(targetLock, next.updatedAt)))
    expect(result.projectionChanged).toEqual(['email'])
    expect(result.item).toMatchObject({ id: next.id, isPrimary: true })
    expect(result.changedPoints).toEqual([expect.objectContaining({ id: former.id, isPrimary: false, change: 'updated' })])
    const state = await cp.list(parentId)
    expect(state.entityUpdatedAt).not.toBe(before.entityUpdatedAt)
    expect(state.primaries.email).toMatchObject({ id: next.id, value: next.value, pending: false })
    expect(state.items.filter((row) => row.isPrimary).map((row) => row.id)).toEqual([next.id])
    expect(state.items).toContainEqual(expect.objectContaining({ id: former.id, value: former.value, isPrimary: false }))
    await acquire(cp, holder.token, 'customers.person', parentId)
    await acquire(cp, holder.token, pointKind, former.id)
    await acquire(cp, holder.token, pointKind, next.id)
  })

  for (const lockTarget of ['person', 'former primary'] as const) {
    test(`promotion changes nothing when another user locks the ${lockTarget}`, async ({ cp }) => {
      const { editor, holder } = await enableLocks(cp, 'pessimistic')
      const parentId = await cp.parent('person')
      const former = (await cp.add(parentId, email('former'), { isPrimary: true })).item
      const next = (await cp.add(parentId, email('next'))).item
      const before = await cp.list(parentId)
      const lock = lockTarget === 'person'
        ? await acquire(cp, holder.token, 'customers.person', parentId)
        : await acquire(cp, holder.token, pointKind, former.id)

      const targetLock = await acquire(cp, editor.token, pointKind, next.id)
      const blocked = await put(cp, editor.token, contactPath, {
        id: next.id, isPrimary: true, entityUpdatedAt: before.entityUpdatedAt,
      }, lockHeaders(targetLock, next.updatedAt))
      await expectLocked(blocked, lock)
      expect(await cp.list(parentId)).toEqual(before)
      await expectActiveLock(cp, editor.token, targetLock)
      await expectActiveLock(cp, holder.token, lock)
      await expectNoIncomingChanges(cp, holder.token)
    })

    test(`reconciliation leaves a pending clear intact when another user locks the ${lockTarget}`, async ({ cp }) => {
      const { editor, holder } = await enableLocks(cp, 'pessimistic')
      const parentId = await cp.parent('person', { primaryEmail: email('former') })
      await clearEmail(parentId)
      const before = await cp.list(parentId)
      expect(before).toMatchObject({ reconciliation: { email: 'required' }, primaries: { email: null } })
      const lock = lockTarget === 'person'
        ? await acquire(cp, holder.token, 'customers.person', parentId)
        : await acquire(cp, holder.token, pointKind, before.items[0].id)
      const blocked = await cp.as(editor.token).call('POST', contactPath + '/reconcile', { entityId: parentId, kinds: ['email'] })
      await expectLocked(blocked, lock)
      expect(await cp.list(parentId)).toEqual(before)
      await expectActiveLock(cp, holder.token, lock)
    })
  }
})
