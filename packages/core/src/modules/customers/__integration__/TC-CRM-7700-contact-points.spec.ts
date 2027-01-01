import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { APIResponse } from '@playwright/test'
import { z } from 'zod'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { extractOperation, undoByToken, skipIfUndoTestsDisabled } from '@open-mercato/core/helpers/integration/undoHarness'
import { isResourceLockEnabled, parseOptimisticLockEnv } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  contactPointReadErrors,
  contactPointUpdateResponseSchema, contactPointWriteResponses,
} from '../lib/contactPoints/responseSchemas'
import {
  test, expect, type ContactFixtures, type ParentKind, parentPath, email, legacyOnly, clearEmail, copyEmail,
  contactPath, versionHeaders, statusBody,
} from './helpers/contactPoints'

export const integrationMeta = { dependsOnModules: ['customers', 'audit_logs', 'query_index', 'auth', 'directory'] }
test.beforeEach(() => test.slow())
const parentKinds = ['person', 'company'] as const
const childLocksEnabled = isResourceLockEnabled(parseOptimisticLockEnv(process.env.OM_OPTIMISTIC_LOCK), 'customers.contact_point')
const writeErrors = contactPointWriteResponses(200, contactPointUpdateResponseSchema, true).errors

async function rejected(response: APIResponse, status: number, code?: string) {
  const descriptor = [...writeErrors, ...contactPointReadErrors].find((entry) => entry.status === status)
  if (!descriptor?.schema) throw new Error(`[internal] Missing contract for HTTP ${status}`)
  const body = await statusBody(response, status)
  descriptor.schema.parse(body)
  if (code) expect(body).toMatchObject({ code })
  return body
}

async function persistedState(entityId: string) {
  return withClient(async (db) => (await db.query(
    `select e.updated_at, e.primary_email, e.primary_email_hash, e.primary_phone, e.primary_phone_digits_hash,
      (select jsonb_agg(to_jsonb(p) order by p.id) from customer_contact_points p where p.entity_id = e.id) as points
      from customer_entities e where e.id = $1`, [entityId],
  )).rows)
}

async function seedBounce(id: string) {
  await withClient((db) => db.query(
    "update customer_contact_points set delivery_status = 'bounced', delivery_status_at = date_trunc('milliseconds', now()) where id = $1", [id],
  ))
}

async function seedProvenance(id: string) {
  await withClient(db => db.query('update customer_contact_points set delivery_source = value where id = $1', [id]))
}

async function expectProvenance(cp: ContactFixtures, kind: ParentKind, id: string, value: string) {
  const parent = await cp.parent(kind)
  const probe = (await cp.add(parent, email())).item
  const copied = await withClient(db => db.query(
    `update customer_contact_points probe set value = target.delivery_source from customer_contact_points target
     where probe.id = $1 and target.id = $2 and probe.organization_id = target.organization_id
       and probe.tenant_id = target.tenant_id and target.delivery_source is not null`, [probe.id, id],
  ))
  expect(copied.rowCount).toBe(1)
  expect((await cp.list(parent, { id: probe.id })).items[0].value).toBe(value)
}

async function health(id: string) {
  return withClient(async (db) => (await db.query(
    'select delivery_status, delivery_status_at, delivery_source is not null as has_source from customer_contact_points where id = $1', [id],
  )).rows[0])
}

async function detail(cp: ContactFixtures, kind: ParentKind, id: string) {
  const response = await cp.call('GET', `${parentPath(kind)}/${id}`)
  const record = z.object({
    id: z.string().uuid(), primaryEmail: z.string().nullish(), primaryPhone: z.string().nullish(), updatedAt: z.string().datetime(),
  })
  return z.record(z.string(), z.unknown()).transform((body) => record.parse(body[kind])).parse(await statusBody(response, 200))
}

async function addSecondaries(cp: ContactFixtures, parentId: string, count: number) {
  const result = []
  for (let index = 0; index < count; index++) result.push((await cp.add(parentId, email(), { isPrimary: false })).item)
  return result
}

for (const kind of parentKinds) {
  test.describe(`7700 ${kind} contact API`, () => {
    test('Reads — ordered pages, off-page labels, combined filters and side-effect-free pending primaries', async ({ cp }) => {
      const org = await cp.organization()
      const scoped = cp.as(cp.superToken, org)
      const id = await scoped.parent(kind)
      const other = await scoped.parent(kind)
      const type = kind === 'person' ? 'work' : 'general'
      const first = (await scoped.add(id, email())).item
      const primary = (await scoped.add(id, email(), { type, isPrimary: true })).item
      const third = (await scoped.add(id, email())).item
      const snapshot = await persistedState(id)
      const firstPage = await scoped.list(id, { pageSize: 1, kind: 'email' })
      expect(firstPage).toMatchObject({ page: 1, total: 3, totalPages: 3, items: [{ id: primary.id }] })
      const secondPage = await scoped.list(id, { page: 2, pageSize: 1, kind: 'email' })
      const [oldest, newest] = [first, third].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
      expect(secondPage.items.map((row) => row.id)).toEqual([oldest.id])
      expect(secondPage.items[0].typeEntry).toBeNull()
      expect(secondPage.primaries.email).toMatchObject({
        pending: false, id: primary.id, value: primary.value, typeEntry: { label: kind === 'person' ? 'Work' : 'General' },
      })
      expect((await scoped.list(id, { page: 3, pageSize: 1 })).items[0].id).toBe(newest.id)
      expect((await scoped.list(id, { id: first.id, kind: 'email' })).items).toEqual([first])
      for (const empty of [await scoped.list(other, { id: first.id }), await scoped.list(id, { id: first.id, kind: 'phone' })]) {
        expect(empty).toMatchObject({ items: [], total: 0 })
      }
      expect(await persistedState(id)).toEqual(snapshot)

      await legacyOnly(id)
      const beforeRead = await persistedState(id)
      const pending = await scoped.list(id)
      expect(pending).toMatchObject({ reconciliation: { email: 'required' }, primaries: { email: { pending: true, id: null, kind: 'email', value: primary.value } }, items: [] })
      expect(await persistedState(id)).toEqual(beforeRead)
      await scoped.reconcile(id, ['email'])
      await clearEmail(id)
      const beforeClearRead = await persistedState(id)
      const cleared = await scoped.list(id)
      expect(cleared).toMatchObject({ reconciliation: { email: 'required' }, primaries: { email: null }, items: [{ isPrimary: false }] })
      expect(await persistedState(id)).toEqual(beforeClearRead)
    })

    test('Validation — strict requests, valid destinations, dictionary kinds and per-parent canonical uniqueness', async ({ cp }) => {
      const scoped = cp.as(cp.superToken, await cp.organization())
      const id = await scoped.parent(kind)
      const other = await scoped.parent(kind)
      const point = (await scoped.add(id, email())).item
      for (const extra of [{ kind: 'email' }, { entityId: other }, { unsupported: true }]) {
        await rejected(await scoped.call('PUT', contactPath, { id: point.id, ...extra }), 400)
      }
      await rejected(await scoped.call('DELETE', `${contactPath}?id=${point.id}`, { id: point.id }), 400)
      for (const fields of [
        { kind: 'email', value: 'bad@@example.test' }, { kind: 'phone', value: '14155552671' },
        { kind: 'phone', value: '+0123456789' }, { kind: 'email', value: '   ' },
        { kind: 'email', value: email(), type: 'missing-' + randomUUID() },
        { kind: 'email', value: email(), type: kind === 'person' ? 'billing' : 'private' },
      ]) {
        await rejected(await scoped.call('POST', contactPath, { entityId: id, ...fields }), 422)
      }
      const phone = await scoped.add(id, '+1 (415) 555-2671', { kind: 'phone' })
      expect(phone.item).toMatchObject({ normalizedValue: '+14155552671', value: '+14155552671' })
      for (const fields of [{ kind: 'email', value: point.value.toUpperCase() }, { kind: 'phone', value: '+1 415 555 2671' }]) {
        await rejected(await scoped.call('POST', contactPath, { entityId: id, ...fields }), 409, 'CONTACT_POINT_DUPLICATE')
        await scoped.add(other, fields.value, { kind: fields.kind })
      }
      expect((await scoped.list(id, { id: phone.item.id })).items[0].value).toBe('+14155552671')
    })

    test('Limit — 50 secondary slots, atomic refusals, promotion swap and primary creation at capacity', async ({ cp }) => {
      const id = await cp.parent(kind)
      const siblings = await addSecondaries(cp, id, 50)
      const primary = (await cp.add(id, email(), { isPrimary: true })).item
      const before = await persistedState(id)
      for (const [method, data] of [
        ['POST', { entityId: id, value: email(), kind: 'email', isPrimary: false }],
        ['POST', { entityId: id, value: email(), kind: 'email', isPrimary: true }],
        ['PUT', { id: primary.id, isPrimary: false }],
      ] as const) {
        await rejected(await cp.call(method, contactPath, data), 422, 'CONTACT_POINT_LIMIT')
        expect(await persistedState(id)).toEqual(before)
      }
      const target = siblings[0]
      await cp.edit(target.id, { isPrimary: true })
      const list = await cp.list(id, { pageSize: 100 })
      expect(list.items.filter((row) => !row.isPrimary)).toHaveLength(50)
      expect(list.items.filter((row) => row.isPrimary).map((row) => row.id)).toEqual([target.id])
      expect((await detail(cp, kind, id)).primaryEmail).toBe(target.value)
      if (kind === 'person') {
        await cp.remove(target.id)
        for (const primaryEmail of [email(), email(), null]) {
          expect((await cp.profile(kind, id, { primaryEmail })).status()).toBe(200)
          const page = await cp.list(id, { pageSize: 100 })
          expect(page.primaries.email?.value ?? null).toBe(primaryEmail)
          expect(page.items.filter((row) => !row.isPrimary)).toHaveLength(50)
        }
      }
    })

    test('Tombstones — 51 deletions retain the newest 50 and fence undo of the purged deletion', async ({ cp }) => {
      skipIfUndoTestsDisabled()
      const id = await cp.parent(kind)
      const primary = (await cp.add(id, email(), { isPrimary: true })).item
      const siblings = await addSecondaries(cp, id, 50)
      const undoTokens = new Map<string, string>()
      const tombstones = async () => withClient(async (db) => (await db.query<{ id: string; deleted_at: Date }>(
        'select id, deleted_at from customer_contact_points where entity_id = $1 and kind = $2 and deleted_at is not null', [id, 'email'],
      )).rows.map((row) => ({ id: row.id, deletedAt: row.deleted_at.toISOString() })))
      const [last, ...earlier] = [primary, ...siblings].reverse()
      for (const row of earlier.reverse()) undoTokens.set(row.id, (await cp.remove(row.id)).operation.undoToken)
      const beforeLast = await tombstones()
      expect(beforeLast).toHaveLength(50)
      const lastDeletion = await cp.remove(last.id)
      undoTokens.set(last.id, lastDeletion.operation.undoToken)
      const byAge = (left: { id: string; deletedAt: string }, right: { id: string; deletedAt: string }) =>
        left.deletedAt < right.deletedAt ? -1 : left.deletedAt > right.deletedAt ? 1 : left.id < right.id ? -1 : left.id > right.id ? 1 : 0
      const [purged, ...retained] = [...beforeLast, { id: last.id, deletedAt: new Date(lastDeletion.deletedAt).toISOString() }].sort(byAge)
      expect((await tombstones()).sort(byAge)).toEqual(retained)
      const purgedUndoToken = undoTokens.get(purged.id)
      expect(purgedUndoToken).toBeTruthy()
      expect((await undoByToken(cp.request, cp.token, purgedUndoToken ?? '')).status()).toBe(409)
    })

    test('Storage failures — page-local unreadable secondary, unreadable primary and atomic failed writes', async ({ cp }) => {
      const id = await cp.parent(kind)
      const primary = (await cp.add(id, email(), { isPrimary: true })).item
      await addSecondaries(cp, id, 20)
      const secondary = (await cp.list(id, { page: 2 })).items[0]
      for (const row of [secondary, primary]) {
        const payload = [12, 16, 16].map((size) => randomBytes(size).toString('base64')).join(':') + ':v1'
        await withClient((db) => db.query('update customer_contact_points set value = $1 where id = $2', [payload, row.id]))
        cp.defer(() => withClient((db) => db.query('delete from customer_contact_points where id = $1', [row.id])))
        const before = await persistedState(id)
        if (!row.isPrimary) await cp.list(id, { kind: 'email', page: 1 })
        for (const page of row.isPrimary ? [1, 2] : [2]) {
          await rejected(await cp.call('GET', `${contactPath}?entityId=${id}&kind=email&page=${page}`), 500, 'CONTACT_POINT_UNREADABLE')
        }
        await rejected(await cp.call('POST', contactPath, { entityId: id, kind: 'email', value: email() }), 500, 'CONTACT_POINT_UNREADABLE')
        expect(await persistedState(id)).toEqual(before)
        if (!row.isPrimary) {
          await cp.add(id, '+14155552672', { kind: 'phone' })
          await withClient((db) => db.query('delete from customer_contact_points where id = $1', [row.id]))
          await cp.add(id, email())
          await cp.list(id, { kind: 'email', page: 2 })
        }
      }
    })
  })
}

for (const kind of parentKinds) {
  test.describe(`7700 ${kind} reconciliation and projection`, () => {
    test('Reconciliation — materialize, overwrite in place, promote a healthy match, then clear', async ({ cp }) => {
      const original = email('original')
      const id = await cp.parent(kind, { primaryEmail: original })
      await legacyOnly(id)
      const pending = await cp.list(id)
      const before = await persistedState(id)
      await rejected(await cp.call('POST', contactPath, { entityId: id, kind: 'email', value: email() }), 409, 'CONTACT_POINT_RECONCILIATION_REQUIRED')
      for (const extra of [{ kinds: ['email', 'email'] }, { kinds: ['email', 'phone', 'email'] }, { kinds: ['email'], extra: true }]) {
        await rejected(await cp.call('POST', contactPath + '/reconcile', { entityId: id, ...extra }), 400)
      }
      expect(await persistedState(id)).toEqual(before)
      const repaired = await cp.reconcile(id, ['email'])
      expect(repaired).toMatchObject({
        previousEntityUpdatedAt: pending.entityUpdatedAt, reconciliation: { email: 'reconciled' },
        projection: { email: original, phone: null }, changedPoints: [{ change: 'created', isPrimary: true, value: original }],
      })
      expect(Date.parse(repaired.entityUpdatedAt)).toBeGreaterThan(Date.parse(pending.entityUpdatedAt))
      expect((await detail(cp, kind, id)).updatedAt).toBe(repaired.entityUpdatedAt)
      expect(await cp.reconcile(id, ['email'])).toMatchObject({
        previousEntityUpdatedAt: repaired.entityUpdatedAt, entityUpdatedAt: repaired.entityUpdatedAt, changedPoints: [],
      })

      const stored = repaired.changedPoints[0]
      const other = (await cp.add(id, email())).item
      const loaded = await cp.list(id)
      const replacement = email('replacement')
      const donor = await cp.parent(kind, { primaryEmail: replacement })
      await copyEmail(id, donor)
      const drifted = await cp.list(id)
      expect(drifted).toMatchObject({ entityUpdatedAt: loaded.entityUpdatedAt, reconciliation: { email: 'required' },
        primaries: { email: { pending: true, id: null, kind: 'email', value: replacement } } })
      expect(drifted.items.every((row) => !row.isPrimary)).toBe(true)
      const overwritten = await cp.reconcile(id, ['email'])
      expect(overwritten).toMatchObject({ previousEntityUpdatedAt: loaded.entityUpdatedAt, projection: { email: replacement },
        changedPoints: [{ id: stored.id, isPrimary: true, value: replacement, change: 'updated' }] })
      expect(Date.parse(overwritten.entityUpdatedAt)).toBeGreaterThan(Date.parse(loaded.entityUpdatedAt))
      await rejected(await cp.call('PUT', contactPath, { id: stored.id, value: email() }, versionHeaders(stored.updatedAt)), 409, 'optimistic_lock_conflict')
      await rejected(await cp.call('PUT', contactPath, {
        id: other.id, isPrimary: true, entityUpdatedAt: loaded.entityUpdatedAt,
      }, versionHeaders(other.updatedAt)), 409, 'optimistic_lock_conflict')

      await seedBounce(other.id)
      await seedProvenance(other.id)
      const bounced = await health(other.id)
      const matching = await cp.parent(kind, { primaryEmail: other.value })
      await copyEmail(id, matching)
      const promoted = await cp.reconcile(id, ['email'])
      expect(promoted.changedPoints).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: other.id, isPrimary: true, deliveryStatus: 'bounced' }),
        expect.objectContaining({ id: stored.id, isPrimary: false }),
      ]))
      expect(await health(other.id)).toEqual(bounced)
      await expectProvenance(cp, kind, other.id, other.value)
      await clearEmail(id)
      const cleared = await cp.reconcile(id, ['email'])
      expect(cleared).toMatchObject({ projection: { email: null }, changedPoints: [{ id: other.id, change: 'deleted', deletedAt: expect.any(String) }] })
      expect((await cp.list(id)).primaries.email).toBeNull()
    })

    test('Reconciliation — a clear followed by the same stored address preserves primary identity and health', async ({ cp }) => {
      const value = email()
      const id = await cp.parent(kind, { primaryEmail: value })
      const row = (await cp.list(id)).items[0]
      await seedBounce(row.id)
      const before = await persistedState(id)
      await withClient(async (db) => {
        const { rows: [saved] } = await db.query('select primary_email, primary_email_hash from customer_entities where id = $1', [id])
        await clearEmail(id)
        expect((await cp.list(id)).reconciliation.email).toBe('required')
        await db.query('update customer_entities set primary_email = $2, primary_email_hash = $3 where id = $1', [id, saved.primary_email, saved.primary_email_hash])
      })
      expect(await cp.list(id)).toMatchObject({ reconciliation: { email: 'reconciled' }, primaries: { email: { id: row.id, value, deliveryStatus: 'bounced' } } })
      expect(await persistedState(id)).toEqual(before)
    })

    test('Versions — three distinct timestamps, atomic promotion and demotion, stale secondary and primary writes', async ({ cp }) => {
      const id = await cp.parent(kind)
      const former = (await cp.add(id, email(), { isPrimary: true })).item
      const target = (await cp.add(id, email('MixedCase'))).item
      expect((await cp.profile(kind, id, { displayName: 'Renamed ' + randomUUID() })).status()).toBe(200)
      const loaded = await cp.list(id)
      expect(new Set([former.updatedAt, target.updatedAt, loaded.entityUpdatedAt]).size).toBe(3)
      const promoted = await cp.edit(target.id, { isPrimary: true, entityUpdatedAt: loaded.entityUpdatedAt }, target.updatedAt)
      expect(promoted).toMatchObject({ projectionChanged: ['email'], item: { isPrimary: true } })
      expect(promoted.changedPoints).toContainEqual(expect.objectContaining({ id: former.id, isPrimary: false, change: 'updated' }))
      expect((await detail(cp, kind, id)).primaryEmail).toBe(kind === 'person' ? target.value.toLowerCase() : target.value)
      const version = promoted.entityUpdatedAt
      const secondary = await cp.edit(former.id, { isPrimary: false, value: email(), entityUpdatedAt: loaded.entityUpdatedAt })
      expect(secondary).toMatchObject({ entityUpdatedAt: version, projectionChanged: [], item: { isPrimary: false } })
      expect((await cp.list(id)).primaries.email?.id).toBe(target.id)
      const removed = await cp.remove(former.id, loaded.entityUpdatedAt, secondary.item.updatedAt)
      expect(removed).toMatchObject({ entityUpdatedAt: version, projectionChanged: [] })
      const value = email()
      await rejected(await cp.call('PUT', contactPath, { id: target.id, value, entityUpdatedAt: loaded.entityUpdatedAt }), 409, 'optimistic_lock_conflict')
      const updated = await cp.edit(target.id, { value, entityUpdatedAt: version })
      const before = await persistedState(id)
      await rejected(await cp.call('DELETE', `${contactPath}?id=${target.id}&entityUpdatedAt=${encodeURIComponent(version)}`), 409, 'optimistic_lock_conflict')
      expect(await persistedState(id)).toEqual(before)
      const deleted = await cp.remove(target.id, updated.entityUpdatedAt, updated.item.updatedAt)
      expect(deleted.projectionChanged).toEqual(['email'])
      expect((await detail(cp, kind, id)).primaryEmail).toBeNull()
      const next = await cp.add(id, email(), { isPrimary: true })
      const demoted = await cp.edit(next.item.id, { isPrimary: false, entityUpdatedAt: next.entityUpdatedAt })
      expect(demoted).toMatchObject({ item: { isPrimary: false }, projectionChanged: ['email'] })
      expect((await detail(cp, kind, id)).primaryEmail).toBeNull()
    })

    test('No-op update — resending the stored fields commits nothing and returns no undo operation', async ({ cp }) => {
      const id = await cp.parent(kind)
      const primary = (await cp.add(id, email('Stored'), { isPrimary: true })).item
      const { entityUpdatedAt } = await cp.list(id)
      const before = await persistedState(id)
      for (const fields of [{ value: primary.value }, { value: primary.value, type: null, isPrimary: true, entityUpdatedAt }]) {
        const response = await cp.call('PUT', contactPath, { id: primary.id, ...fields }, versionHeaders(primary.updatedAt))
        const body = contactPointUpdateResponseSchema.parse(await statusBody(response, 200))
        expect(response.headers()['x-om-operation']).toBeUndefined()
        expect(body).toMatchObject({ entityUpdatedAt, changedPoints: [], projectionChanged: [], item: { id: primary.id, updatedAt: primary.updatedAt } })
        expect(await persistedState(id)).toEqual(before)
      }
      const respelled = await cp.edit(primary.id, { value: primary.value.toLowerCase() }, primary.updatedAt)
      expect(respelled.item.updatedAt).not.toBe(primary.updatedAt)
      expect(await persistedState(id)).not.toEqual(before)
    })

    test('Concurrency — only one competing promotion can commit against the same parent version', async ({ cp }) => {
      const id = await cp.parent(kind)
      await cp.add(id, email(), { isPrimary: true })
      const [left, right] = await addSecondaries(cp, id, 2)
      const { entityUpdatedAt } = await cp.list(id)
      const responses = await Promise.all([left, right].map((row) => cp.call('PUT', contactPath, {
        id: row.id, isPrimary: true, entityUpdatedAt,
      }, versionHeaders(row.updatedAt))))
      expect(responses.map((response) => response.status()).sort()).toEqual([200, 409])
      const winner = responses.find((response) => response.ok())!
      const success = contactPointUpdateResponseSchema.parse(await winner.json())
      expect(extractOperation(winner)).toBeTruthy()
      await rejected(responses.find((response) => !response.ok())!, 409, 'optimistic_lock_conflict')
      const list = await cp.list(id)
      expect(list.items.filter((row) => row.isPrimary)).toEqual([success.item])
      expect(list.primaries.email?.id).toBe(success.item.id)
      expect((await detail(cp, kind, id)).primaryEmail).toBe(success.item.value)
    })

    test('Reads under concurrent writes — twenty snapshots agree with their primary and parent version', async ({ cp }) => {
      const id = await cp.parent(kind)
      const left = (await cp.add(id, email(), { isPrimary: true })).item
      const right = (await cp.add(id, email())).item
      const versions = new Map<string, string>()
      for (let wave = 0; wave < 5; wave++) {
        const target = wave % 2 === 0 ? right : left
        const batch = await Promise.all([
          cp.list(id), cp.list(id), cp.edit(target.id, { isPrimary: true }), cp.list(id), cp.list(id),
        ] as const)
        for (const page of [batch[0], batch[1], batch[3], batch[4]]) {
          for (const destination of ['email', 'phone'] as const) {
            const rows = page.items.filter((row) => row.kind === destination && row.isPrimary)
            const summary = page.primaries[destination]
            expect(rows).toHaveLength(destination === 'email' ? 1 : 0)
            if (rows.length) expect(summary).toEqual({ ...rows[0], pending: false })
            else expect(summary).toBeNull()
          }
          const primary = page.primaries.email!.id!
          const prior = versions.get(page.entityUpdatedAt)
          if (prior) expect(primary).toBe(prior)
          versions.set(page.entityUpdatedAt, primary)
        }
      }
      expect(versions.size).toBeGreaterThan(1)
    })

    test('Legacy bridge — formatted phone, unchanged resend, health, matching secondary, null and safe rollback of an old-instance delete', async ({ cp }) => {
      const original = email()
      const primaryPhone = '+1 (415) 555-2671'
      const id = await cp.parent(kind, { primaryEmail: original, primaryPhone })
      const initial = await cp.list(id)
      const first = initial.items.find((row) => row.kind === 'email')!
      expect(initial).toMatchObject({ reconciliation: { phone: 'reconciled', email: 'reconciled' },
        primaries: { email: { value: original, pending: false }, phone: { value: '+14155552671', pending: false } } })
      const secondary = (await cp.add(id, '+14155552680', { kind: 'phone' })).item
      const beforePhoneEdit = await detail(cp, kind, id)
      expect(beforePhoneEdit.primaryPhone).toBe(primaryPhone)
      const edited = await cp.edit(secondary.id, { value: '+14155552681' })
      expect(edited).toMatchObject({ projectionChanged: [], entityUpdatedAt: beforePhoneEdit.updatedAt })
      expect(await detail(cp, kind, id)).toEqual(beforePhoneEdit)

      await seedBounce(first.id)
      await seedProvenance(first.id)
      const bounced = await health(first.id)
      expect((await cp.profile(kind, id, { primaryEmail: ' ' + original.toUpperCase() + ' ' })).status()).toBe(200)
      expect(await health(first.id)).toEqual(bounced)
      await expectProvenance(cp, kind, first.id, original)
      const next = email()
      expect((await cp.profile(kind, id, { primaryEmail: next })).status()).toBe(200)
      expect((await cp.list(id)).primaries.email).toMatchObject({ id: first.id, value: next })
      expect(await health(first.id)).toEqual({ delivery_status: 'unknown', delivery_status_at: null, has_source: false })
      const matching = (await cp.add(id, email())).item
      await seedBounce(matching.id)
      const matchHealth = await health(matching.id)
      expect((await cp.profile(kind, id, { primaryEmail: matching.value })).status()).toBe(200)
      expect((await cp.list(id)).primaries.email).toMatchObject({ id: matching.id, deliveryStatus: 'bounced' })
      expect(await health(matching.id)).toEqual(matchHealth)

      expect((await cp.profile(kind, id, { primaryEmail: null })).status()).toBe(200)
      expect((await cp.list(id, { kind: 'email' }))).toMatchObject({ primaries: { email: null }, items: [{ id: first.id, isPrimary: false }] })
      expect(await withClient(async (db) => (await db.query('select deleted_at from customer_contact_points where id = $1', [matching.id])).rows[0].deleted_at)).toBeTruthy()
      const beforeLegacyDelete = await persistedState(id)
      await withClient(async (db) => {
        await db.query('begin')
        try {
          const table = kind === 'person' ? 'customer_people' : 'customer_companies'
          const owner = [id, cp.scope.organizationId, cp.scope.tenantId]
          const scope = 'organization_id = $2 and tenant_id = $3'
          expect((await db.query(`delete from ${table} where entity_id = $1 and ${scope}`, owner)).rowCount).toBe(1)
          await expect(db.query(`delete from customer_entities where id = $1 and ${scope}`, owner)).rejects.toMatchObject({
            code: '23503', constraint: 'customer_contact_points_entity_id_foreign',
          })
        } finally {
          await db.query('rollback')
        }
      })
      expect(await persistedState(id)).toEqual(beforeLegacyDelete)
      expect((await detail(cp, kind, id)).primaryPhone).toBe(primaryPhone)

      const oldId = await cp.parent(kind, { primaryEmail: original })
      await legacyOnly(oldId)
      expect((await cp.profile(kind, oldId, { displayName: 'Legacy ' + randomUUID(), primaryEmail: original })).status()).toBe(200)
      expect(await cp.list(oldId)).toMatchObject({ items: [], reconciliation: { email: 'required' } })
    })

    test('Delivery health — case-only child write preserves a bounce and a new destination resets it', async ({ cp }) => {
      const id = await cp.parent(kind)
      const target = (await cp.add(id, email())).item
      await seedBounce(target.id)
      await seedProvenance(target.id)
      const before = await health(target.id)
      expect(before.delivery_status).toBe('bounced')
      const spelling = await cp.edit(target.id, { value: target.value.toUpperCase() })
      expect(spelling.item).toMatchObject({ deliveryStatus: 'bounced', deliveryStatusAt: expect.any(String), value: target.value.toUpperCase() })
      expect(await health(target.id)).toEqual(before)
      await expectProvenance(cp, kind, target.id, target.value)
      expect((await cp.edit(target.id, { value: email() })).item).toMatchObject({ deliveryStatus: 'unknown', deliveryStatusAt: null })
      expect(await health(target.id)).toEqual({ delivery_status: 'unknown', delivery_status_at: null, has_source: false })
    })
  })
}

type ReplayOperation = NonNullable<ReturnType<typeof extractOperation>>

function replayOperation(response: APIResponse, status = 200) {
  expect(response.status()).toBe(status)
  const operation = extractOperation(response)
  if (!operation) throw new Error('[internal] Expected x-om-operation with an undo token')
  return operation
}

async function replayActor(cp: ContactFixtures) {
  const { token } = await cp.user(['customers.*', 'audit_logs.*'])
  return cp.as(token)
}

async function undoContactAction(actor: ContactFixtures, operation: ReplayOperation | null, status = 200) {
  if (!operation) throw new Error('[internal] Missing undo operation')
  const response = await actor.call('POST', '/api/audit_logs/audit-logs/actions/undo', { undoToken: operation.undoToken })
  expect(response.status()).toBe(status)
  if (status === 200) expect(await response.json()).toMatchObject({ ok: true, logId: operation.logId })
}

async function redoContactAction(actor: ContactFixtures, operation: ReplayOperation | null, status = 200) {
  if (!operation) throw new Error('[internal] Missing redo operation')
  const response = await actor.call('POST', '/api/audit_logs/audit-logs/actions/redo', { logId: operation.logId })
  expect(response.status()).toBe(status)
  return response
}

async function deleteContactParent(cp: ContactFixtures, kind: ParentKind, id: string) {
  return replayOperation(await cp.call('DELETE', `${parentPath(kind)}?id=${id}`))
}

async function expectParentPrimary(cp: ContactFixtures, entityId: string, value: string, id?: string) {
  const list = await cp.list(entityId)
  expect(list.reconciliation.email).toBe('reconciled')
  expect(list.primaries.email).toMatchObject({ pending: false, value, ...(id && { id }) })
  expect(list.items.filter(item => item.kind === 'email' && item.isPrimary)).toEqual([
    expect.objectContaining({ value, ...(id && { id }) }),
  ])
}

async function storedContactHistory(entityId: string) {
  return withClient(async client => (await client.query<{
    id: string; is_primary: boolean; delivery_status: string; delivery_status_at: Date | null; has_source: boolean; deleted_at: Date | null
  }>(`select id, is_primary, delivery_status, delivery_status_at, delivery_source is not null as has_source, deleted_at from customer_contact_points
     where entity_id = $1 order by id`, [entityId])).rows)
}

for (const kind of ['person', 'company'] as const) {
  test.describe(`TC-CRM-7700 ${kind} contact-point undo and redo`, () => {
    test.beforeEach(() => skipIfUndoTestsDisabled())

    test('replays child creation, edits and deletion with the original child ID', async ({ cp }) => {
      const actor = await replayActor(cp)
      const id = await cp.parent(kind)
      const original = email('create')
      const updated = email('edit')
      const created = await actor.add(id, original)
      const pointId = created.item.id
      await undoContactAction(actor, created.operation)
      expect((await cp.list(id)).items).toHaveLength(0)
      await redoContactAction(actor, created.operation)
      expect((await cp.list(id)).items).toEqual([expect.objectContaining({ id: pointId, value: original })])

      const edited = await actor.edit(pointId, { value: updated })
      await undoContactAction(actor, edited.operation)
      expect((await cp.list(id)).items[0]).toMatchObject({ id: pointId, value: original })
      const redone = replayOperation(await redoContactAction(actor, edited.operation))
      expect((await cp.list(id)).items[0]).toMatchObject({ id: pointId, value: updated })
      await undoContactAction(actor, redone)
      expect((await cp.list(id)).items[0]).toMatchObject({ id: pointId, value: original })

      const deleted = await actor.remove(pointId)
      expect((await cp.list(id)).items).toHaveLength(0)
      await undoContactAction(actor, deleted.operation)
      expect((await cp.list(id)).items[0]).toMatchObject({ id: pointId, value: original })
      await redoContactAction(actor, deleted.operation)
      expect((await cp.list(id)).items).toHaveLength(0)
    })

    for (const step of ['undo after redo', 'redo after undo'] as const) {
      test(`an intervening edit fences ${step}`, async ({ cp }) => {
        const actor = await replayActor(cp)
        const id = await cp.parent(kind)
        const original = email('case')
        const { item } = await cp.add(id, original)
        const edited = await actor.edit(item.id, { value: email('edit') })
        await undoContactAction(actor, edited.operation)
        if (step === 'undo after redo') {
          const redone = replayOperation(await redoContactAction(actor, edited.operation))
          const finalValue = email('newer')
          await cp.edit(item.id, { value: finalValue })
          await undoContactAction(actor, redone, 409)
          expect((await cp.list(id)).items[0]).toMatchObject({ id: item.id, value: finalValue })
        } else {
          await cp.edit(item.id, { value: original.toUpperCase() })
          await redoContactAction(actor, edited.operation, 409)
          expect((await cp.list(id)).items[0]).toMatchObject({ id: item.id, value: original.toUpperCase() })
        }
      })
    }

    test('fences an older promotion and accepts an unrelated parent rename', async ({ cp }) => {
      const actor = await replayActor(cp)
      const id = await cp.parent(kind)
      const first = await cp.add(id, email('first'))
      const second = await cp.add(id, email('second'))
      const promoted = await actor.edit(first.item.id, { isPrimary: true, entityUpdatedAt: first.entityUpdatedAt })
      const newer = await cp.edit(second.item.id, { isPrimary: true, entityUpdatedAt: promoted.entityUpdatedAt })
      await undoContactAction(actor, promoted.operation, 409)
      await expectParentPrimary(cp, id, second.item.value, second.item.id)
      expect((await actor.profile(kind, id, { displayName: `Renamed ${randomUUID()}` })).status()).toBe(200)
      await undoContactAction(cp, newer.operation)
      await expectParentPrimary(cp, id, first.item.value, first.item.id)
    })

    test('refuses to restore a deleted value that another row now owns', async ({ cp }) => {
      const actor = await replayActor(cp)
      const id = await cp.parent(kind)
      const { item } = await cp.add(id, email('reused'))
      const deleted = await actor.remove(item.id)
      const readded = await cp.add(id, item.value)
      expect(readded.item.id).not.toBe(item.id)
      const before = await cp.list(id)
      await undoContactAction(actor, deleted.operation, 409)
      expect(await cp.list(id)).toEqual(before)
    })

    for (const newerEdit of [false, true]) {
      test(`parent update undo ${newerEdit ? 'refuses a newer child edit' : 'restores the bridged child'}`, async ({ cp }) => {
        const actor = await replayActor(cp)
        const original = email('before')
        const replacement = email('after')
        const id = await cp.parent(kind, { primaryEmail: original })
        const pointId = (await cp.list(id)).items[0].id
        const update = replayOperation(await actor.profile(kind, id, { primaryEmail: replacement }))
        await expectParentPrimary(cp, id, replacement, pointId)
        if (newerEdit) {
          const value = email('newer')
          const list = await cp.list(id)
          await cp.edit(pointId, { value, entityUpdatedAt: list.entityUpdatedAt })
          await undoContactAction(actor, update, 409)
          await expectParentPrimary(cp, id, value, pointId)
        } else {
          await undoContactAction(actor, update)
          await expectParentPrimary(cp, id, original, pointId)
        }
      })
    }

    for (const direction of ['undo', 'redo'] as const) {
      test(`a new sibling that would own the restored value fences parent update ${direction}`, async ({ cp }) => {
        const actor = await replayActor(cp)
        const original = email('a')
        const replacement = email('b')
        const id = await cp.parent(kind, { primaryEmail: original })
        const update = replayOperation(await actor.profile(kind, id, { primaryEmail: replacement }))
        if (direction === 'redo') await undoContactAction(actor, update)
        await cp.add(id, direction === 'undo' ? original : replacement)
        const before = await cp.list(id)
        expect(before.items).toHaveLength(2)
        if (direction === 'undo') await undoContactAction(actor, update, 409)
        else await redoContactAction(actor, update, 409)
        expect(await cp.list(id)).toEqual(before)
      })
    }

    test('undo and redo of a legacy-only profile overwrite reconcile the original row', async ({ cp }) => {
      const actor = await replayActor(cp)
      const original = email('legacy')
      const replacement = email('new')
      const id = await cp.parent(kind, { primaryEmail: original })
      await legacyOnly(id)
      expect((await cp.list(id)).reconciliation.email).toBe('required')
      const update = replayOperation(await actor.profile(kind, id, { primaryEmail: replacement }))
      const pointId = (await cp.list(id)).items[0].id
      await undoContactAction(actor, update)
      await expectParentPrimary(cp, id, original, pointId)
      await redoContactAction(actor, update)
      await expectParentPrimary(cp, id, replacement, pointId)
    })

    for (const resendsProjection of [false, true]) {
      test(`a later promotion survives replay of a name change${resendsProjection ? ' resending the current primary' : ''}`, async ({ cp }) => {
        const actor = await replayActor(cp)
        const original = email('profile')
        const oldName = `Original ${randomUUID()}`
        const name = `Changed ${randomUUID()}`
        const id = await cp.parent(kind, { displayName: oldName, primaryEmail: original })
        const secondary = await cp.add(id, email('promote'))
        const renamed = replayOperation(await actor.profile(kind, id, {
          displayName: name, ...(resendsProjection && { primaryEmail: original }),
        }))
        await cp.edit(secondary.item.id, { isPrimary: true, entityUpdatedAt: (await cp.list(id)).entityUpdatedAt })
        await undoContactAction(actor, renamed)
        await expectParentPrimary(cp, id, secondary.item.value, secondary.item.id)
        const detail = async () => (await (await cp.call('GET', `${parentPath(kind)}/${id}`)).json())[kind]
        expect(await detail()).toMatchObject({ displayName: oldName })
        await redoContactAction(actor, renamed)
        await expectParentPrimary(cp, id, secondary.item.value, secondary.item.id)
        expect(await detail()).toMatchObject({ displayName: name })
      })
    }

    test('replays parent creation with original IDs and fences undo after a later contact point', async ({ cp }) => {
      const actor = await replayActor(cp)
      const original = email('create-primary')
      const { id, response } = await actor.createParent(kind, { primaryEmail: original })
      const created = replayOperation(response, 201)
      const pointId = (await cp.list(id)).items[0].id
      await undoContactAction(actor, created)
      expect(await storedContactHistory(id)).toEqual([])
      expect((await cp.call('GET', `${parentPath(kind)}/${id}`)).status()).toBe(404)
      const redone = replayOperation(await redoContactAction(actor, created))
      await expectParentPrimary(cp, id, original, pointId)
      await cp.add(id, email('later'))
      const before = await cp.list(id)
      await undoContactAction(actor, redone, 409)
      expect(await cp.list(id)).toEqual(before)
    })

    test('restores every live and deleted row across the history page boundary', async ({ cp }) => {
      const actor = await replayActor(cp)
      const id = await cp.parent(kind, { primaryEmail: email('primary') })
      const donor = await cp.parent(kind)
      const [original, moved] = await Promise.all([addSecondaries(cp, id, 50), addSecondaries(cp, donor, 3)])
      const deletedIds = [original[0].id, original[1].id, original[2].id, moved[0].id]
      await withClient(async db => {
        expect((await db.query('update customer_contact_points set entity_id = $1 where entity_id = $2 and not is_primary', [id, donor])).rowCount).toBe(3)
        await db.query(`update customer_contact_points set deleted_at = updated_at, delivery_status = 'invalid',
          delivery_status_at = updated_at where entity_id = $1 and id = any($2::uuid[])`, [id, deletedIds])
      })
      await seedBounce(moved[1].id)
      await seedProvenance(moved[1].id)
      const before = await storedContactHistory(id)
      expect(before).toHaveLength(54)
      expect(before.filter(row => row.deleted_at !== null).map(row => row.id).sort()).toEqual(deletedIds.sort())
      expect(before).toContainEqual(expect.objectContaining({ id: moved[1].id, delivery_status: 'bounced', deleted_at: null }))
      const liveValues = async () => (await cp.list(id, { pageSize: 100 })).items.map(({ id: pointId, value }) => ({ pointId, value }))
      const liveBefore = await liveValues()
      const deletion = await deleteContactParent(actor, kind, id)
      expect(await storedContactHistory(id)).toEqual([])
      await undoContactAction(actor, deletion)
      expect(await storedContactHistory(id)).toEqual(before)
      expect(await liveValues()).toEqual(liveBefore)
      await expectProvenance(cp, kind, moved[1].id, moved[1].value)
      await cp.add(id, email('after-restore'))
      const changed = await storedContactHistory(id)
      await redoContactAction(actor, deletion, 409)
      expect(await storedContactHistory(id)).toEqual(changed)
      expect((await cp.call('GET', `${parentPath(kind)}/${id}`)).status()).toBe(200)
    })

    for (const change of ['none', 'reconcile', 'change projection'] as const) {
      test(`deleting, undoing and redoing a legacy-only record after ${change}`, async ({ cp }) => {
        const actor = await replayActor(cp)
        const original = email('legacy-delete')
        const id = await cp.parent(kind, { primaryEmail: original })
        await legacyOnly(id)
        const deletion = await deleteContactParent(actor, kind, id)
        await undoContactAction(actor, deletion)
        const restored = await cp.list(id)
        expect(restored).toMatchObject({ items: [], reconciliation: { email: 'required' },
          primaries: { email: { pending: true, value: original } } })
        if (change === 'none') {
          await redoContactAction(actor, deletion)
          expect((await cp.call('GET', `${parentPath(kind)}/${id}`)).status()).toBe(404)
        } else {
          if (change === 'reconcile') await cp.reconcile(id, ['email'])
          else {
            const donor = await cp.parent(kind, { primaryEmail: email('changed') })
            await copyEmail(id, donor)
          }
          const before = await cp.list(id)
          await redoContactAction(actor, deletion, 409)
          expect(await cp.list(id)).toEqual(before)
        }
      })
    }
  })
}

test('TC-CRM-7700 person delete replay requires manage for historical logs and view to restore contact rows', async ({ cp }) => {
  skipIfUndoTestsDisabled()
  const audit = ['audit_logs.undo_self', 'audit_logs.undo_tenant']
  const auditOnly = cp.as((await cp.user(audit)).token)
  const manager = cp.as((await cp.user([...audit, 'customers.people.manage'])).token)
  const oldId = await cp.parent('person')
  const legacyDelete = await deleteContactParent(cp, 'person', oldId)
  await withClient(async db => {
    const updated = await db.query(`update action_logs set command_payload = null
      where id = $1 and resource_kind = 'customers.person' and resource_id = $2 and snapshot_before is not null`, [legacyDelete.logId, oldId])
    expect(updated.rowCount).toBe(1)
  })
  await undoContactAction(auditOnly, legacyDelete, 403)
  await undoContactAction(manager, legacyDelete)
  expect((await cp.call('GET', `${parentPath('person')}/${oldId}`)).status()).toBe(200)

  const emptyId = await cp.parent('person')
  const emptyDelete = await deleteContactParent(cp, 'person', emptyId)
  await undoContactAction(auditOnly, emptyDelete, 403)
  await undoContactAction(manager, emptyDelete)
  expect((await cp.call('GET', `${parentPath('person')}/${emptyId}`)).status()).toBe(200)

  const currentId = await cp.parent('person', { primaryEmail: email('protected') })
  const history = await storedContactHistory(currentId)
  expect(history).toHaveLength(1)
  const operation = await deleteContactParent(cp, 'person', currentId)
  await undoContactAction(auditOnly, operation, 403)
  await undoContactAction(manager, operation, 404)
  expect((await cp.call('GET', `${parentPath('person')}/${currentId}`)).status()).toBe(404)
  expect(await storedContactHistory(currentId)).toEqual([])

  const authorized = cp.as((await cp.user([...audit, 'customers.people.manage', 'customers.people.view'])).token)
  await undoContactAction(authorized, operation)
  expect(await storedContactHistory(currentId)).toEqual(history)
})


type Probe = { method: string; path: string; data?: Record<string, unknown> }
function contactRoutes(entityId: string, id: string): Probe[] {
  return [
    { method: 'GET', path: `${contactPath}?entityId=${entityId}&id=${id}` },
    { method: 'GET', path: `${contactPath}/type-options?entityId=${entityId}` },
    { method: 'POST', path: contactPath, data: { entityId, kind: 'email', value: email() } },
    { method: 'PUT', path: contactPath, data: { id, value: email() } },
    { method: 'DELETE', path: `${contactPath}?id=${id}` },
    { method: 'POST', path: contactPath + '/reconcile', data: { entityId, kinds: ['email'] } },
  ]
}

async function uniformFailure(actor: ContactFixtures, probes: Probe[], status: number, version?: string) {
  let first: unknown
  for (const { method, path, data } of probes) {
    for (const headers of version ? [{}, versionHeaders(version)] : [{}]) {
      const body = await rejected(await actor.call(method, path, data, headers), status)
      if (first === undefined) first = body
      else expect(body).toEqual(first)
    }
  }
  return first
}

test.describe('7700 contact point access', () => {
  for (const kind of parentKinds) {
    test(`${kind} — authentication, feature combinations, wildcard and unknown IDs across every route`, async ({ cp }) => {
      const id = await cp.parent(kind)
      const row = (await cp.add(id, email())).item
      const routes = contactRoutes(id, row.id)
      await withCredentialIsolatedRequest(async (anonymous) => {
        for (const { method, path, data } of routes) {
          const response = await anonymous.fetch(path, { method, data, maxRedirects: 0 })
          await rejected(response, 401)
        }
      })
      const feature = kind === 'person' ? 'customers.people' : 'customers.companies'
      const none = cp.as((await cp.user([])).token)
      const forbidden = await uniformFailure(none, routes, 403)
      for (const suffix of ['view', 'manage']) {
        const actor = cp.as((await cp.user([`${feature}.${suffix}`])).token)
        const probes = suffix === 'view' ? routes.filter((probe) => probe.method !== 'GET') : routes
        expect(await uniformFailure(actor, probes, 403)).toEqual(forbidden)
        if (suffix === 'view') {
          expect((await actor.list(id)).items.map((item) => item.id)).toEqual([row.id])
          await actor.options(id)
        }
      }
      const wildcard = cp.as((await cp.user(['customers.*'])).token)
      expect((await wildcard.list(id)).items[0].id).toBe(row.id)
      await wildcard.options(id)
      const created = await wildcard.add(id, email())
      await wildcard.edit(created.item.id, { value: email() })
      await wildcard.remove(created.item.id)
      await wildcard.reconcile(id, ['email'])

      const unknown = await uniformFailure(wildcard, contactRoutes(randomUUID(), randomUUID()), 404, row.updatedAt)
      const otherFeature = kind === 'person' ? 'customers.companies' : 'customers.people'
      const wrongKind = cp.as((await cp.user([otherFeature + '.view', otherFeature + '.manage'])).token)
      expect(await uniformFailure(wrongKind, routes, 404, row.updatedAt)).toEqual(unknown)
    })

    test(`${kind} — foreign tenant and foreign organization are indistinguishable from unknown IDs`, async ({ cp }) => {
      const id = await cp.parent(kind)
      const target = (await cp.add(id, email())).item
      const routes = contactRoutes(id, target.id)
      const admin = cp.as(cp.superToken)
      const tenantResponse = await admin.call('POST', '/api/directory/tenants', { name: 'Contact QA ' + randomUUID() })
      const tenant = z.object({ id: z.string().uuid() }).parse(await statusBody(tenantResponse, 201))
      cp.defer(async () => { expect((await admin.call('DELETE', '/api/directory/tenants?id=' + tenant.id)).ok()).toBe(true) })
      const foreign = await cp.organization(undefined, tenant.id)
      const local = await cp.organization()
      for (const [org, tenantId] of [[local, cp.scope.tenantId], [foreign, tenant.id]]) {
        const principal = await cp.user(['customers.*'], org, [org], tenantId)
        const actor = cp.as(principal.token, org)
        const localId = await actor.parent(kind)
        const own = await actor.add(localId, email())
        expect((await actor.list(localId)).items[0].id).toBe(own.item.id)
        const baseline = await uniformFailure(actor, contactRoutes(randomUUID(), randomUUID()), 404)
        expect(await uniformFailure(actor, routes, 404, target.updatedAt)).toEqual(baseline)
      }
    })

    test(`${kind} — deleted row with no usable client version is hidden`, async ({ cp }) => {
      const id = await cp.parent(kind)
      const row = (await cp.add(id, email())).item
      const removed = await cp.remove(row.id)
      expect(removed.updatedAt).not.toBe(row.updatedAt)
      for (const version of [undefined, 'not-a-version', OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION]) {
        await rejected(await cp.call('PUT', contactPath, { id: row.id, value: email() }, versionHeaders(version)), 404)
      }
      if (childLocksEnabled) {
        expect(await rejected(await cp.call('PUT', contactPath, { id: row.id, value: email() }, versionHeaders(row.updatedAt)), 409, 'optimistic_lock_conflict'))
          .toMatchObject({ error: 'record_modified', expectedUpdatedAt: row.updatedAt, currentUpdatedAt: removed.updatedAt })
      }
    })

    test(`${kind} — deleted row remains hidden with a valid header when child locking is disabled`, async ({ cp }) => {
      test.skip(childLocksEnabled, 'Requires OM_OPTIMISTIC_LOCK to disable customers.contact_point in the app environment')
      const row = (await cp.add(await cp.parent(kind), email())).item
      await cp.remove(row.id)
      await rejected(await cp.call('PUT', contactPath, { id: row.id, value: email() }, versionHeaders(row.updatedAt)), 404)
    })
  }

  for (const selection of ['all', 'narrow', 'outside', 'empty', 'account-outside'] as const) {
    test(`organization scope — ${selection} selection with a two-organization grant`, async ({ cp }) => {
      const home = await cp.organization()
      const allowed = await cp.organization()
      const outside = await cp.organization()
      const features = ['customers.people.view', 'customers.people.manage']
      const parentDetail = (actor: ContactFixtures, parentId: string) => actor.call('GET', `${parentPath('person')}/${parentId}`)
      if (selection === 'account-outside') {
        const editor = await cp.user(features, allowed, [home])
        const id = await cp.parent('person', {}, home)
        for (const selectedOrg of [undefined, home]) {
          const actor = cp.as(editor.token, selectedOrg)
          expect((await parentDetail(actor, id)).status()).toBe(200)
          const created = await actor.add(id, email())
          expect((await actor.list(id)).items.map(item => item.id)).toEqual([created.item.id])
          await actor.remove(created.item.id, created.entityUpdatedAt, created.item.updatedAt)
        }
        return
      }
      const editor = await cp.user(features, home, selection === 'empty' ? [] : [home, allowed])
      const org = selection === 'outside' ? outside : allowed
      const id = await cp.parent('person', {}, org)
      const point = (await cp.as(cp.superToken, org).add(id, email())).item
      const routes = contactRoutes(id, point.id)
      if (selection === 'empty') {
        for (const selectedOrg of [undefined, '__all__']) {
          const actor = cp.as(editor.token, selectedOrg)
          expect((await parentDetail(actor, id)).status()).toBe(403)
          expect(await uniformFailure(actor, routes, 403)).toEqual({ error: expect.any(String) })
        }
        return
      }
      const baseline = await uniformFailure(cp, contactRoutes(randomUUID(), randomUUID()), 404)
      const selections = selection === 'outside' ? [home, allowed, '__all__', outside] : [selection === 'all' ? '__all__' : home]
      for (const selectedOrg of selections) {
        expect((await parentDetail(cp.as(editor.token, selectedOrg), id)).status()).toBe(404)
        expect(await uniformFailure(cp.as(editor.token, selectedOrg), routes, 404, point.updatedAt)).toEqual(baseline)
      }
      if (selection === 'all') {
        const selected = cp.as(editor.token, allowed)
        expect((await parentDetail(selected, id)).status()).toBe(200)
        const created = await selected.add(id, email())
        const updated = await selected.edit(created.item.id, { value: email() }, created.item.updatedAt)
        await selected.remove(created.item.id, updated.entityUpdatedAt, updated.item.updatedAt)
        expect((await selected.list(id)).items.map(item => item.id)).toEqual([point.id])
      }
    })
  }
})

const dictionaryRowsSchema = z.object({
  items: z.array(z.object({ id: z.string().uuid(), organizationId: z.string().uuid(), value: z.string(), label: z.string() })),
})

function typeDictionaryPath(kind: ParentKind) {
  return `/api/customers/dictionaries/${kind}_contact_types`
}

async function persistedTypeDictionary(cp: ContactFixtures, kind: ParentKind) {
  const response = await cp.call('GET', typeDictionaryPath(kind) + '?labels=base')
  return dictionaryRowsSchema.parse(await statusBody(response, 200)).items
}

async function typeDictionaryOrg(cp: ContactFixtures, kind: ParentKind, parentId?: string) {
  const orgId = await cp.organization(parentId)
  cp.defer(async () => {
    const params = [orgId, `contact_points.${kind}_type`]
    const localEntries = await withClient(async db => (await db.query<{ id: string }>(
      'select id from customer_dictionary_entries where organization_id = $1 and kind = $2', params,
    )).rows)
    const admin = cp.as(cp.superToken, orgId)
    for (const { id } of localEntries) {
      expect((await admin.call('DELETE', `${typeDictionaryPath(kind)}/${id}?id=${id}`)).status()).toBe(200)
    }
    await withClient(db => db.query('delete from customer_dictionary_kind_settings where organization_id = $1 and kind = $2', params))
  })
  return orgId
}

async function dictionaryState(tenantId: string, organizations: string[]) {
  return withClient(async db => {
    const params = [tenantId, ['contact_points.person_type', 'contact_points.company_type'], organizations]
    const entries = await db.query('select id, organization_id, kind, updated_at from customer_dictionary_entries where tenant_id = $1 and kind = any($2::text[]) and organization_id = any($3::uuid[]) order by id', params)
    const settings = await db.query('select id, organization_id, kind, updated_at from customer_dictionary_kind_settings where tenant_id = $1 and kind = any($2::text[]) and organization_id = any($3::uuid[]) order by id', params)
    return { entries: entries.rows, settings: settings.rows }
  })
}

for (const kind of parentKinds) {
  const defaults = kind === 'person' ? ['mobile', 'private', 'work'] : ['billing', 'general', 'switchboard']
  const storedKind = `contact_points.${kind}_type`
  const dictionaryPath = typeDictionaryPath(kind)

  test.describe(`TC-CRM-7700 ${kind} contact type dictionary`, () => {
    test('a leaf editor uses virtual defaults without writing dictionary data, and kind settings do not affect them', async ({ cp }) => {
      const root = await typeDictionaryOrg(cp, kind)
      const leaf = await typeDictionaryOrg(cp, kind, root)
      const sibling = await typeDictionaryOrg(cp, kind, root)
      const fixtureOrgs = [root, leaf, sibling]
      const defaultValue = kind === 'person' ? 'work' : 'general'
      const collection = kind === 'person' ? 'people' : 'companies'
      const token = (await cp.user([`customers.${collection}.manage`, `customers.${collection}.view`], leaf, [leaf])).token
      const editor = cp.as(token, leaf)
      const admin = cp.as(cp.superToken, leaf)
      const id = await admin.parent(kind)
      expect(await dictionaryState(cp.scope.tenantId, fixtureOrgs)).toEqual({ entries: [], settings: [] })
      const options = await editor.options(id)
      expect(options.items.map(option => option.value).sort()).toEqual(defaults)
      expect(options.items.every(option => option.isDefault && option.label.length > 0)).toBe(true)
      const { item } = await editor.add(id, email('leaf'), { type: defaultValue })
      expect((await editor.list(id, { id: item.id })).items).toMatchObject([{
        type: defaultValue, typeEntry: { label: options.items.find(option => option.value === defaultValue)!.label },
      }])
      expect(await dictionaryState(cp.scope.tenantId, fixtureOrgs)).toEqual({ entries: [], settings: [] })
      const settings = await admin.call('PATCH', '/api/customers/dictionaries/kind-settings', {
        kind: storedKind, visibleInTags: false, selectionMode: 'multi',
      })
      expect(await statusBody(settings, 200)).toMatchObject({ kind: storedKind, visibleInTags: false, selectionMode: 'multi' })
      expect(await editor.options(id)).toEqual(options)

      const first = await admin.call('POST', dictionaryPath, { value: defaultValue, label: 'Overridden default label' })
      const materialized = z.object({ id: z.string().uuid(), value: z.string() }).parse(await statusBody(first, 201))
      const entries = await persistedTypeDictionary(admin, kind)
      expect(entries.map(entry => entry.value).sort()).toEqual(defaults)
      expect(entries).toContainEqual(expect.objectContaining({ id: materialized.id, value: defaultValue, organizationId: leaf, label: 'Overridden default label' }))
      for (const entry of entries) {
        expect((await admin.call('DELETE', `${dictionaryPath}/${entry.id}?id=${entry.id}`)).status()).toBe(200)
      }
      expect(await editor.options(id)).toEqual(options)
    })

    test('the first custom entry materializes local defaults, restores their IDs on redo, and fences a later edit', async ({ cp }) => {
      skipIfUndoTestsDisabled()
      const root = await typeDictionaryOrg(cp, kind)
      const leaf = await typeDictionaryOrg(cp, kind, root)
      const sibling = await typeDictionaryOrg(cp, kind, root)
      const admin = cp.as(cp.superToken, leaf)
      const token = (await cp.user(['customers.settings.manage', 'customers.*', 'audit_logs.*'], leaf, [leaf])).token
      const actor = cp.as(token, leaf)
      const id = await admin.parent(kind)
      const initial = await admin.options(id)
      const value = 'custom-' + randomUUID()
      const operation = replayOperation(await actor.call('POST', dictionaryPath, { value, label: 'Custom type' }), 201)
      const created = await persistedTypeDictionary(admin, kind)
      expect(created.map(entry => entry.value).sort()).toEqual([...defaults, value].sort())
      expect(created.every(entry => entry.organizationId === leaf)).toBe(true)
      expect(await persistedTypeDictionary(cp.as(cp.superToken, root), kind)).toEqual([])
      expect(await persistedTypeDictionary(cp.as(cp.superToken, sibling), kind)).toEqual([])
      expect((await admin.options(id)).items.every(item => !item.isDefault)).toBe(true)
      await undoContactAction(actor, operation)
      expect(await admin.options(id)).toEqual(initial)
      expect(await persistedTypeDictionary(admin, kind)).toEqual([])
      const redone = replayOperation(await redoContactAction(actor, operation))
      expect(await persistedTypeDictionary(admin, kind)).toEqual(created)
      const defaultRow = created.find(entry => entry.value === defaults[0])!
      expect((await admin.call('PATCH', `${dictionaryPath}/${defaultRow.id}`, { label: 'Administrator edit' })).status()).toBe(200)
      const edited = await persistedTypeDictionary(admin, kind)
      await undoContactAction(actor, redone, 409)
      expect(await persistedTypeDictionary(admin, kind)).toEqual(edited)
    })

    test('pages and searches inherited options, preserves removed tokens, and returns to virtual defaults when emptied', async ({ cp }) => {
      const root = await typeDictionaryOrg(cp, kind)
      const leaf = await typeDictionaryOrg(cp, kind, root)
      const rootAdmin = cp.as(cp.superToken, root)
      const leafAdmin = cp.as(cp.superToken, leaf)
      const id = await leafAdmin.parent(kind)
      const other = await leafAdmin.parent(kind === 'person' ? 'company' : 'person')
      const inherited = 'ancestor-' + randomUUID()
      const filter = 'needle-' + randomUUID()
      const label = `ZZZ ${filter}`
      const local = 'local-' + randomUUID()
      expect((await rootAdmin.call('POST', dictionaryPath, { value: inherited, label })).status()).toBe(201)
      const localRow = z.object({ id: z.string().uuid() }).parse(await statusBody(
        await leafAdmin.call('POST', dictionaryPath, { value: local, label: 'Local row' }), 201,
      ))
      const first = await leafAdmin.options(id, { pageSize: 1 })
      expect(first.items).toMatchObject([{ value: local }])
      const last = await leafAdmin.options(id, { page: first.total, pageSize: 1 })
      expect(last.items).toMatchObject([{ value: inherited, label }])
      expect(await leafAdmin.options(id, { q: filter })).toMatchObject({ total: 1, items: [{ value: inherited, label, isDefault: false }] })
      expect(await leafAdmin.options(other, { q: filter })).toMatchObject({ total: 0, items: [] })
      const fromAncestor = await leafAdmin.add(id, email('inherited'), { type: inherited })
      expect(fromAncestor.item.typeEntry).toMatchObject({ label })
      const old = await leafAdmin.add(id, email('removed-type'), { type: local })
      expect((await leafAdmin.call('DELETE', `${dictionaryPath}/${localRow.id}?id=${localRow.id}`)).status()).toBe(200)
      expect((await leafAdmin.list(id, { id: old.item.id })).items).toMatchObject([{ type: local, typeEntry: null }])
      expect((await leafAdmin.edit(old.item.id, { type: local, value: email('retained') })).item).toMatchObject({ type: local, typeEntry: null })
      const materialized = (await leafAdmin.options(id)).items
      expect(materialized.map(item => item.value).sort()).toEqual([...defaults, inherited].sort())
      expect(materialized.every(item => !item.isDefault)).toBe(true)
      for (const entry of await persistedTypeDictionary(rootAdmin, kind)) {
        expect((await rootAdmin.call('DELETE', `${dictionaryPath}/${entry.id}?id=${entry.id}`)).status()).toBe(200)
      }
      const empty = await leafAdmin.options(id)
      expect(empty.items.map(item => item.value).sort()).toEqual(defaults)
      expect(empty.items.every(item => item.isDefault)).toBe(true)
    })
  })
}


function uniqueMailToken() {
  const word = Array.from(randomBytes(18), (byte) => String.fromCharCode(97 + (byte % 26))).join('')
  return `${word}@${word}.${word}`
}

async function listProjection(cp: ContactFixtures, kind: ParentKind, query: Record<string, string>, id: string) {
  const response = await cp.call('GET', parentPath(kind) + '?' + new URLSearchParams(query))
  const { items } = z.object({ items: z.array(z.object({ id: z.string().uuid(), primary_email: z.string().nullish() })) })
    .parse(await statusBody(response, 200))
  return items.find((item) => item.id === id)?.primary_email
}

for (const kind of parentKinds) {
  test(`7700 ${kind} warm detail, list, email filter and search follow profile, promotion and reconciliation`, async ({ cp }) => {
    expect(process.env.ENABLE_CRUD_API_CACHE, 'Run through the cache-enabled managed integration runner').toBe('true')
    const seeded = uniqueMailToken()
    const id = await cp.parent(kind, { primaryEmail: seeded })
    const secondary = uniqueMailToken()
    const promotion = (await cp.add(id, secondary)).item
    const repaired = uniqueMailToken()
    const donor = await cp.parent(kind, { primaryEmail: repaired })
    const exactEmailFilterAvailable = await withClient(async (db) => (await db.query<{ plain: boolean }>(
      'select primary_email = $2 as plain from customer_entities where id = $1', [id, seeded],
    )).rows[0]?.plain === true)
    async function visible(value: string) {
      expect((await detail(cp, kind, id)).primaryEmail).toBe(value)
      const queries: Record<string, string>[] = exactEmailFilterAvailable ? [{ id }, { email: value }, { search: value }] : [{ id }, { search: value }]
      for (const query of queries) {
        await expect.poll(() => listProjection(cp, kind, query, id), { timeout: 20_000 }).toBe(value)
      }
    }
    const original = (await detail(cp, kind, id)).primaryEmail!
    await visible(original)
    expect(await listProjection(cp, kind, { search: secondary }, id)).toBeUndefined()
    const profileEmail = uniqueMailToken()
    expect((await cp.profile(kind, id, { primaryEmail: profileEmail })).status()).toBe(200)
    await visible(profileEmail)
    await cp.edit(promotion.id, { isPrimary: true }, promotion.updatedAt)
    await visible(secondary)
    await copyEmail(id, donor)
    const result = await cp.reconcile(id, ['email'])
    expect(result.projection.email).toBe(repaired)
    await visible(repaired)
  })
}

test('7700 Storage — the migrated contact-point encryption map is active for the fixture scope', async ({ cp }) => {
  const { rows } = await withClient((db) => db.query(
    `select id from encryption_maps where entity_id = 'customers:customer_contact_point' and is_active and deleted_at is null
       and ((tenant_id = $1 and (organization_id = $2 or organization_id is null)) or (tenant_id is null and organization_id is null))`,
    [cp.scope.tenantId, cp.scope.organizationId],
  ))
  expect(rows.length).toBeGreaterThan(0)
})

async function searchHits(cp: ContactFixtures, kind: ParentKind, search: string) {
  const response = await cp.call('GET', parentPath(kind) + '?' + new URLSearchParams({ search }))
  const { items } = z.object({ items: z.array(z.object({ id: z.string().uuid() })) }).parse(await statusBody(response, 200))
  return items.map((item) => item.id)
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', '..')

function reindexEveryEntity(tenantId: string, organizationId: string): string {
  return execFileSync(process.execPath, [
    path.join(repoRoot, 'packages', 'cli', 'dist', 'bin.js'),
    'query_index', 'reindex', '--tenant', tenantId, '--org', organizationId, '--force', '--partitions', '1',
  ], {
    cwd: path.join(repoRoot, 'apps', 'mercato'), encoding: 'utf8', timeout: 300_000,
    env: { ...process.env, FORCE_COLOR: '0', NODE_NO_WARNINGS: '1' },
  })
}

test('7700 Storage — a completed full reindex omits secondary-only values, delivery provenance and child records', async ({ cp }) => {
  test.setTimeout(420_000)
  const org = await cp.organization()
  const actor = cp.as((await cp.user(['customers.*', 'query_index.reindex'], org, [org])).token)
  const tenant = actor.scope.tenantId
  const fixtures: { kind: ParentKind; primary: string; value: string; source: string; valueParent: string }[] = []
  for (const kind of parentKinds) {
    const primary = uniqueMailToken()
    const valueParent = await actor.parent(kind, { primaryEmail: primary })
    const sourceParent = await actor.parent(kind)
    const value = uniqueMailToken()
    const source = uniqueMailToken()
    await actor.add(valueParent, value)
    const tagged = (await actor.add(sourceParent, email())).item
    const carrier = (await actor.add(sourceParent, source)).item
    await withClient(async (db) => {
      await db.query('update customer_contact_points dest set delivery_source = src.value from customer_contact_points src where dest.id = $1 and src.id = $2', [tagged.id, carrier.id])
      await db.query('delete from customer_contact_points where id = $1', [carrier.id])
    })
    fixtures.push({ kind, primary, value, source, valueParent })
  }

  const types = ['customers:customer_entity', 'customers:customer_person_profile', 'customers:customer_company_profile', 'customers:customer_contact_point']
  for (const entityType of types) {
    const answers = await actor.call('POST', '/api/query_index/reindex', { entityType, force: true })
    expect(await statusBody(answers, 200)).toMatchObject({ ok: true })
  }
  await drainIntegrationQueue('events')
  await expect.poll(async () => withClient(async (db) => (await db.query<{ outcome: string }>(
    `select distinct case when message = ('Reindex completed for ' || entity_type) then 'completed:' || entity_type
        else (details->>'refused') || ':' || entity_type end as outcome
      from indexer_status_logs where source = 'query_index'
      and handler = 'event:query_index.reindex' and tenant_id = $1 and organization_id = $2
      and entity_type = any($3::text[])
      and (message = ('Reindex completed for ' || entity_type) or details ? 'refused')`,
    [tenant, org, types],
  )).rows.map((row) => row.outcome).sort()), { timeout: 90_000 }).toEqual([
    ...types.slice(0, 3).map((type) => `completed:${type}`),
    `excluded-entity-type:${types[3]}`,
  ].sort())

  reindexEveryEntity(tenant, org)
  await drainIntegrationQueue('events')
  const swept = await withClient(async (db) => (await db.query<{ entity_type: string; message: string }>(
    `select entity_type, message from indexer_status_logs where source = 'query_index'
      and handler = 'cli:query_index.reindex' and tenant_id = $1 and organization_id = $2`,
    [tenant, org],
  )).rows)
  expect(swept.filter((row) => row.message === `Reindex completed for ${row.entity_type}`).map((row) => row.entity_type))
    .toEqual(expect.arrayContaining(types.slice(0, 3)))
  expect(swept.filter((row) => row.entity_type === types[3])).toEqual([])

  await withClient(async (db) => {
    const parentRows = await db.query(
      "select entity_id from entity_indexes where tenant_id = $1 and entity_type = 'customers:customer_entity' and entity_id = any($2::text[])",
      [tenant, fixtures.map((fixture) => fixture.valueParent)],
    )
    expect(parentRows.rows.length).toBe(fixtures.length)
    const indexed = await db.query('select 1 from entity_indexes where tenant_id = $1 and entity_type = $2 limit 1', [tenant, types[3]])
    expect(indexed.rows).toEqual([])
    const tokens = await db.query(
      `select 1 from search_tokens st join search_token_entity_types et on et.id = st.entity_type
        where st.tenant_id = $1 and et.name = $2 limit 1`,
      [tenant, types[3]],
    )
    expect(tokens.rows).toEqual([])
    for (const { value, source } of fixtures) {
      for (const needle of [value, source]) {
        const docs = await db.query('select entity_id from entity_indexes where tenant_id = $1 and strpos(lower(doc::text), lower($2)) > 0 limit 1', [tenant, needle])
        expect(docs.rows).toEqual([])
      }
    }
  })
  for (const { kind, primary, value, source, valueParent } of fixtures) {
    await expect.poll(() => searchHits(actor, kind, primary), { timeout: 20_000 }).toEqual([valueParent])
    for (const needle of [value, source]) expect(await searchHits(actor, kind, needle)).toEqual([])
  }
})

function auditStringPaths(input: unknown, needle: string, path = ''): string[] {
  if (typeof input === 'string') return input.includes(needle) ? [path] : []
  if (!input || typeof input !== 'object') return []
  return Object.entries(input).flatMap(([key, value]) => {
    const next = path ? `${path}/${key}` : key
    return [...(key.includes(needle) ? [next] : []), ...auditStringPaths(value, needle, next)]
  })
}

const contactAuditListSchema = z.object({
  items: z.array(z.object({
    id: z.string().uuid(), resourceKind: z.string(), resourceId: z.string(), undoToken: z.string().nullable(),
  }).passthrough()),
}).passthrough()

for (const kind of parentKinds) {
  test(`TC-CRM-7700 ${kind} related audit history and export disclose only projection transitions`, async ({ cp }) => {
    const first = email('old-primary')
    const second = email('new-primary')
    const neverPrimary = email('always-secondary')
    const provenance = email('delivery-source')
    const id = await cp.parent(kind)
    const sourceParent = await cp.parent(kind)
    const source = await cp.add(sourceParent, provenance)
    const created = await cp.add(id, first, { isPrimary: true })
    const secondary = await cp.add(id, second)
    const privateRow = await cp.add(id, neverPrimary)
    const seeded = await withClient(async db => (await db.query(
      `update customer_contact_points target set delivery_source = donor.value,
        delivery_status = 'bounced', delivery_status_at = target.updated_at
       from customer_contact_points donor
       where donor.id = $1 and target.entity_id = $2 and target.organization_id = donor.organization_id
         and target.tenant_id = donor.tenant_id`, [source.item.id, id],
    )).rowCount)
    expect(seeded).toBe(3)
    const promoted = await cp.edit(secondary.item.id, { isPrimary: true, entityUpdatedAt: secondary.entityUpdatedAt }, secondary.item.updatedAt)
    expect(promoted.item.deliveryStatus).toBe('bounced')
    await withClient(db => db.query('update customer_contact_points set is_primary = false where entity_id = $1 and id = $2', [id, secondary.item.id]))
    const reconciliation = await cp.reconcile(id, ['email'])
    expect(reconciliation.changedPoints).toEqual([expect.objectContaining({ id: secondary.item.id, isPrimary: true, deliveryStatus: 'bounced' })])
    const bridged = replayOperation(await cp.profile(kind, id, { primaryEmail: first }))
    await expectParentPrimary(cp, id, first, created.item.id)

    const actions = '/api/audit_logs/audit-logs/actions'
    const auditQuery = (resourceKind: string, resourceId: string, related = false) => '?' + new URLSearchParams({
      resourceKind, resourceId, includeRelated: String(related), organizationId: cp.scope.organizationId,
    })
    const movements = [
      { logId: created.operation.logId, field: 'primaryEmail', path: 'primaryEmail', before: null, after: first },
      { logId: promoted.operation.logId, field: 'primaryEmail', path: 'primaryEmail', before: first, after: second },
      { logId: bridged.logId, field: 'entity.primaryEmail', path: 'entity/primaryEmail', before: second, after: first },
    ]
    async function readAudit(actor: ContactFixtures, query: string, expectedMoves: typeof movements) {
      const body = await statusBody(await actor.call('GET', actions + query), 200)
      const list = contactAuditListSchema.parse(body)
      const serialized = JSON.stringify(body)
      expect(serialized).not.toContain(neverPrimary)
      expect(serialized).not.toContain(provenance)
      for (const value of [first, second]) {
        const allowed = expectedMoves.flatMap(move => {
          const index = list.items.findIndex(entry => entry.id === move.logId)
          const base = `items/${index}`
          return [
            ...(move.before === value ? [`${base}/snapshotBefore/${move.path}`, `${base}/changes/${move.field}/from`] : []),
            ...(move.after === value ? [`${base}/snapshotAfter/${move.path}`, `${base}/changes/${move.field}/to`] : []),
          ]
        })
        expect(auditStringPaths(body, value).sort()).toEqual(allowed.sort())
      }

      const response = await actor.call('GET', actions + '/export' + query)
      expect(response.status()).toBe(200)
      expect(response.headers()['content-type']).toContain('text/csv')
      const csv = await response.text()
      expect(csv.split(/\r?\n/)[0]).toBe('When,User,Action,Field,Old Value,New Value,Source')
      expect(csv).not.toContain(neverPrimary)
      expect(csv).not.toContain(provenance)
      const valueRows = csv.split(/\r?\n/).filter(line => line.includes(first) || line.includes(second))
      expect(valueRows).toHaveLength(expectedMoves.length)
      for (const move of expectedMoves) {
        const cells = `,${move.field},${move.before ?? ''},${move.after},`
        const matchingRows = valueRows.filter(line => line.includes(cells))
        expect(matchingRows).toHaveLength(1)
        const rest = matchingRows[0].replace(cells, '')
        expect(rest).not.toContain(first)
        expect(rest).not.toContain(second)
      }
      return list.items
    }

    const auditReader = await cp.user(['audit_logs.view_self', 'audit_logs.view_tenant'], cp.scope.organizationId, [cp.scope.organizationId])
    for (const actor of [cp.as(auditReader.token, cp.scope.organizationId), cp]) {
      const related = await readAudit(actor, auditQuery(`customers.${kind}`, id, true), movements)
      expect(related.map(entry => entry.id)).toContain(bridged.logId)
      for (const child of [created, secondary, privateRow]) {
        const rowId = child.item.id
        const events = [created, secondary, promoted, privateRow].filter(event => event.item.id === rowId)
        const eventIds = events.map(event => event.operation.logId)
        const direct = await readAudit(actor, auditQuery('customers.contact_point', rowId), movements.filter(move => eventIds.includes(move.logId)))
        expect(direct.map(entry => entry.id).sort()).toEqual(eventIds.sort())
        for (const eventId of eventIds) {
          expect(related).toContainEqual(expect.objectContaining({
            id: eventId, resourceId: rowId, resourceKind: 'customers.contact_point',
            parentResourceKind: `customers.${kind}`, parentResourceId: id,
          }))
        }
      }
      const reconcileQuery = auditQuery('customers.contact_point_reconcile', id)
      const reconcileLogs = await readAudit(actor, reconcileQuery, [])
      expect(reconcileLogs).toMatchObject([{
        commandId: 'customers.contact_points.reconcile', resourceKind: 'customers.contact_point_reconcile', resourceId: id,
        parentResourceKind: `customers.${kind}`, parentResourceId: id, undoToken: null,
      }])
      expect(related.map(entry => entry.id)).toContain(reconcileLogs[0].id)
      const available = contactAuditListSchema.parse(await statusBody(
        await actor.call('GET', actions + reconcileQuery + '&undoableOnly=true'), 200,
      ))
      expect(available.items).toEqual([])
    }
  })
}
