import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createProductFixture } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { entityReferenceLockKey } from '@open-mercato/shared/lib/entities/reference-lock'
import {
  CUSTOMER_ENTITY_ID,
  cleanupOwned,
  createOwned,
  createPerson,
  loadPreview,
  mergeBody,
  postMerge,
  scopeOf,
  sqlRows,
  type OwnedRecord,
  type Scope,
} from './helpers/entityMerge'

export const integrationMeta = { dependsOnModules: ['customers', 'catalog'] }

const REFUSED = [400, 404, 409]
const count = async (sql: string, params: unknown[]) => Number((await sqlRows<{ n: string }>(sql, params))[0].n)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function holdingCustomerLock<T>(scope: Scope, customerId: string, run: (release: () => Promise<void>) => Promise<T>): Promise<T> {
  return withClient(async (client) => {
    await client.query('begin')
    await client.query('select pg_advisory_xact_lock(hashtextextended($1::text, 0))', [
      entityReferenceLockKey({ entityId: CUSTOMER_ENTITY_ID, recordId: customerId, ...scope }),
    ])
    let released = false
    const release = async () => {
      if (released) return
      released = true
      await client.query('commit')
    }
    try {
      return await run(release)
    } finally {
      if (!released) await client.query('rollback').catch(() => undefined)
    }
  })
}

async function pendingFor(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return Promise.race([promise.then(() => false), sleep(ms).then(() => true)])
}

test.describe('TC-CRM-ENTITY-MERGE-RACE: merge versus concurrent writers (PostgreSQL advisory locks)', () => {
  test('a writer that commits before the merge is included in the merge', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const leftId = await createPerson(request, token, stamp, 'Left', owned)
      const rightId = await createPerson(request, token, stamp, 'Right', owned)
      const comment = await createOwned(request, token, '/api/customers/comments', { entityId: rightId, body: `Writer first ${stamp}` }, [])
      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      const response = await postMerge(request, token, 'people', mergeBody(preview))
      expect(response.status(), await response.text()).toBe(200)
      expect((await sqlRows<{ entity_id: string }>('select entity_id from customer_comments where id = $1', [comment]))[0].entity_id).toBe(leftId)
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })

  test('a writer that arrives after the merge is refused and creates no reference to the source', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const leftId = await createPerson(request, token, stamp, 'Left', owned)
      const rightId = await createPerson(request, token, stamp, 'Right', owned)
      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      expect((await postMerge(request, token, 'people', mergeBody(preview))).status()).toBe(200)
      const attempts: Array<[string, APIResponse]> = [
        ['comment', await apiRequest(request, 'POST', '/api/customers/comments', { token, data: { entityId: rightId, body: 'late' } })],
        ['interaction', await apiRequest(request, 'POST', '/api/customers/interactions', { token, data: { entityId: rightId, interactionType: 'task', title: 'late' } })],
        ['address', await apiRequest(request, 'POST', '/api/customers/addresses', { token, data: { entityId: rightId, addressLine1: 'late' } })],
      ]
      for (const [label, response] of attempts) expect(REFUSED, `${label} on the merged-away source returned ${response.status()}`).toContain(response.status())
      for (const table of ['customer_comments', 'customer_interactions', 'customer_addresses']) {
        expect(await count(`select count(*) n from ${table} where entity_id = $1`, [rightId]), `${table} must hold nothing for the source`).toBe(0)
      }
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })

  test('merge and concurrent writers on both people serialize: nothing is left on the source and every accepted write follows the survivor', async ({ request }) => {
    test.slow()
    test.setTimeout(240_000)
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    const writers = 6
    try {
      const thirdId = await createPerson(request, token, stamp, 'Third', owned)
      for (let round = 0; round < 3; round += 1) {
        const leftId = await createPerson(request, token, stamp, `Left${round}`, owned)
        const rightId = await createPerson(request, token, stamp, `Right${round}`, owned)
        const reassignable = await createOwned(request, token, '/api/customers/interactions', { entityId: thirdId, interactionType: 'task', title: `Reassign ${stamp}-${round}` }, [])
        const preview = await loadPreview(request, token, 'people', leftId, rightId)
        const accepted: string[] = []
        const track = async (promise: Promise<APIResponse>, label: string) => {
          const response = await promise
          expect([201, ...REFUSED], `${label} returned ${response.status()}`).toContain(response.status())
          if (response.status() === 201) accepted.push((await readJsonSafe<{ id: string }>(response))!.id)
        }
        const writes = Array.from({ length: writers }, (_, index) => [
          track(apiRequest(request, 'POST', '/api/customers/comments', { token, data: { entityId: rightId, body: `src comment ${round}-${index}` } }), 'comment on source'),
          track(apiRequest(request, 'POST', '/api/customers/interactions', { token, data: { entityId: rightId, interactionType: 'task', title: `src interaction ${round}-${index}` } }), 'interaction on source'),
          track(apiRequest(request, 'POST', '/api/customers/comments', { token, data: { entityId: leftId, body: `survivor comment ${round}-${index}` } }), 'comment on survivor'),
        ]).flat()
        const reassign = apiRequest(request, 'PUT', '/api/customers/interactions', { token, data: { id: reassignable, entityId: rightId } })
          .then((response) => expect([200, ...REFUSED], `reassignment onto the source returned ${response.status()}`).toContain(response.status()))
        const [merge] = await Promise.all([postMerge(request, token, 'people', mergeBody(preview)), ...writes, reassign])
        expect([200, 409], `the merge serializes with every writer: it lands or is refused as stale, never a deadlock or 500 (got ${merge.status()})`).toContain(merge.status())
        if (merge.status() === 409) {
          const refreshed = await loadPreview(request, token, 'people', leftId, rightId)
          const retry = await postMerge(request, token, 'people', mergeBody(refreshed))
          expect(retry.status(), 'a refreshed merge lands once the writers are done').toBe(200)
        }

        for (const table of ['customer_comments', 'customer_interactions', 'customer_addresses']) {
          expect(await count(`select count(*) n from ${table} where entity_id = $1`, [rightId]), `${table}: nothing may stay on the merged-away source`).toBe(0)
        }
        const [moved] = await sqlRows<{ entity_id: string }>('select entity_id from customer_interactions where id = $1', [reassignable])
        expect(moved.entity_id, 'a reassignment never lands on the source').not.toBe(rightId)
        if (accepted.length > 0) {
          expect(await count(
            `select count(*) n from (select id, entity_id from customer_comments union all select id, entity_id from customer_interactions) rows where id = any($1::uuid[]) and entity_id = $2`,
            [accepted, leftId],
          ), 'every accepted write that targeted source or survivor ends up on the survivor').toBe(accepted.length)
        }
      }
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })

  test('two merges in opposite directions over the same pair do not deadlock: exactly one wins and the other is refused', async ({ request }) => {
    test.slow()
    test.setTimeout(240_000)
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      for (let round = 0; round < 4; round += 1) {
        const firstId = await createPerson(request, token, stamp, `A${round}`, owned)
        const secondId = await createPerson(request, token, stamp, `B${round}`, owned)
        const forward = await loadPreview(request, token, 'people', firstId, secondId)
        const reverse = await loadPreview(request, token, 'people', secondId, firstId)
        const [one, two] = await Promise.all([
          postMerge(request, token, 'people', mergeBody(forward)),
          postMerge(request, token, 'people', mergeBody(reverse)),
        ])
        const statuses = [one.status(), two.status()].sort()
        expect(statuses[0], `round ${round}: one merge wins (${statuses.join(',')})`).toBe(200)
        expect(REFUSED, `round ${round}: the loser is refused cleanly (${statuses.join(',')})`).toContain(statuses[1])
        expect(await count('select count(*) n from customer_entities where id = any($1::uuid[]) and deleted_at is null', [[firstId, secondId]])).toBe(1)
      }
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })

  test('merges sharing one person across two pairs run in opposite lock orders without deadlock', async ({ request }) => {
    test.slow()
    test.setTimeout(240_000)
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      for (let round = 0; round < 3; round += 1) {
        const ids = [await createPerson(request, token, stamp, `X${round}`, owned), await createPerson(request, token, stamp, `Y${round}`, owned), await createPerson(request, token, stamp, `Z${round}`, owned)]
        const sorted = [...ids].sort()
        const first = await loadPreview(request, token, 'people', sorted[0], sorted[1])
        const second = await loadPreview(request, token, 'people', sorted[2], sorted[1])
        const [one, two] = await Promise.all([postMerge(request, token, 'people', mergeBody(first)), postMerge(request, token, 'people', mergeBody(second))])
        const statuses = [one.status(), two.status()].sort()
        expect(statuses[0], `round ${round}: ${statuses.join(',')}`).toBe(200)
        expect([200, ...REFUSED], `round ${round}: no deadlock or 500 (${statuses.join(',')})`).toContain(statuses[1])
      }
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })

  test('customer writers wait on the same customer lock the merge takes and proceed once it is released', async ({ request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const scope = scopeOf(token)
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const personId = await createPerson(request, token, stamp, 'Locked', owned)
      const writes: Array<[string, () => Promise<APIResponse>]> = [
        ['comment create', () => apiRequest(request, 'POST', '/api/customers/comments', { token, data: { entityId: personId, body: `held ${stamp}` } })],
        ['interaction create', () => apiRequest(request, 'POST', '/api/customers/interactions', { token, data: { entityId: personId, interactionType: 'task', title: `held ${stamp}` } })],
        ['address create', () => apiRequest(request, 'POST', '/api/customers/addresses', { token, data: { entityId: personId, addressLine1: `held ${stamp}` } })],
      ]
      for (const [label, send] of writes) {
        await holdingCustomerLock(scope, personId, async (release) => {
          const pending = send()
          expect(await pendingFor(pending, 1_500), `${label} must wait while the customer lock is held`).toBe(true)
          await release()
          const response = await pending
          expect(response.status(), `${label} completes once the lock is released`).toBe(201)
        })
      }
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })

  test('a merge holding the customer locks blocks price edits until it commits, and a price edit that commits first invalidates the preview', async ({ request }) => {
    test.slow()
    test.setTimeout(180_000)
    const token = await getAuthToken(request, 'admin')
    const scope = scopeOf(token)
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const productId = await createProductFixture(request, token, { title: `Race prices ${stamp}`, sku: `race-${stamp}` })
      owned.push({ path: '/api/catalog/products', id: productId })
      const priceKindId = await createOwned(request, token, '/api/catalog/price-kinds', { code: `race-${stamp}`, title: `Race ${stamp}`, currencyCode: 'PLN' }, owned)
      const leftId = await createPerson(request, token, stamp, 'Left', owned)
      const rightId = await createPerson(request, token, stamp, 'Right', owned)
      const newPrice = (customerId: string, net: number) => createOwned(request, token, '/api/catalog/prices', {
        productId, customerId, priceKindId, currencyCode: 'PLN', minQuantity: 1, unitPriceNet: String(net), taxRate: 0,
      }, owned)
      const leftPrice = await newPrice(leftId, 100)
      await newPrice(rightId, 90)
      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      const group = preview.preflight.choices[0]
      const leftRow = group.left.find((row) => row.id === leftPrice)!

      await holdingCustomerLock(scope, leftId, async (release) => {
        const edit = apiRequest(request, 'PUT', '/api/catalog/prices', {
          token, data: { id: leftPrice, unitPriceNet: '150' }, headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: leftRow.updatedAt },
        })
        expect(await pendingFor(edit, 1_500), 'a price edit waits while the customer lock is held').toBe(true)
        await release()
        expect((await edit).status(), 'the edit lands once the lock is released').toBe(200)
      })

      const stale = await postMerge(request, token, 'people', mergeBody(preview, {}, 'left'))
      expect(stale.status(), 'the committed edit invalidates the accepted preview').toBe(409)
      expect((await readJsonSafe<{ code?: string }>(stale))?.code).toBe('merge_prices_changed')
      expect(await count('select count(*) n from customer_entities where id = $1 and deleted_at is null', [rightId])).toBe(1)

      const fresh = await loadPreview(request, token, 'people', leftId, rightId)
      expect((await postMerge(request, token, 'people', mergeBody(fresh, {}, 'left'))).status()).toBe(200)
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })
})
