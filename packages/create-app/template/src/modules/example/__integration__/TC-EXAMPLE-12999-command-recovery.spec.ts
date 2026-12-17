import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = {
  description: 'Requires the direct-mode shared2/compound1/env-key recovery fixture profile',
  dependsOnModules: ['example', 'auth', 'directory', 'audit_logs'],
  requiredEnvVars: ['OM_ENABLE_TEST_COMMAND_RECOVERY_FIXTURE'],
}

const endpoint = '/api/example/command-recovery-fixture'

type FixtureResponse = {
  committed?: boolean
  mode?: string
  status?: string
  reconciled?: boolean
  snapshotBefore?: unknown
  snapshotAfter?: unknown
  hasUndoToken?: boolean
  hasRedoInput?: boolean
}

function fixture(request: APIRequestContext, actor: ScopedActor, action: string, operationId: string,
  options: { fault?: 'unavailable' | 'wrong-key' | 'none'; undoable?: boolean; replay?: boolean; organizationId?: string } = {}) {
  const { organizationId = actor.homeOrgId, ...data } = options
  return apiRequest(request, 'POST', endpoint, {
    token: actor.token,
    headers: { Cookie: `om_selected_org=${organizationId}` },
    data: { action, operationId, ...data },
  })
}

async function cleanupFixture(request: APIRequestContext, actor: ScopedActor, operationId: string) {
  const result = await fixture(request, actor, 'cleanup', operationId)
  expect(result.status()).toBe(200)
  expect(await result.json()).toMatchObject({ deleted: true, auditCleanup: 'disposable-environment-teardown' })
  expect((await fixture(request, actor, 'read', operationId)).status()).toBe(404)
}

async function cleanupFixtures(request: APIRequestContext, actor: ScopedActor, operationIds: string[]) {
  try {
    const results = await Promise.allSettled(operationIds.map((operationId) => cleanupFixture(request, actor, operationId)))
    for (const result of results) if (result.status === 'rejected') throw result.reason
  } finally {
    await actor.cleanup()
  }
}

test.describe('TC-EXAMPLE-12999: real committed command recovery HTTP boundaries', () => {
  test.setTimeout(180_000)

  test('post-commit encryption returns HTTP503/Retry-After, preserves snapshots, and gates undoable payloads', async ({ request, page }, testInfo) => {
    const actor = await createMinimalRoleUser(request, { features: ['example.todos.manage'], label: '12999-encryption' })
    const operations: string[] = []
    try {
      for (const fault of ['unavailable', 'wrong-key'] as const) {
        const operationId = randomUUID()
        operations.push(operationId)
        const failed = await fixture(request, actor, 'begin', operationId, { fault })
        expect(failed.status()).toBe(503)
        if (fault === 'unavailable') {
          expect(failed.headers()['retry-after']).toBe('7')
        } else {
          expect(failed.headers()['retry-after']).toBeUndefined()
        }
        expect(await failed.json()).toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
        const read = await fixture(request, actor, 'read', operationId)
        expect(read.status()).toBe(200)
        expect(await read.json()).toMatchObject({ committed: true, status: 'domain_committed', snapshotBefore: { fixture: 'before' }, quotaFixture: { staff: '1', portal: '1', trustProxyDepth: '0' } })
        const recovered = await fixture(request, actor, 'reconcile', operationId)
        expect(recovered.status()).toBe(200)
        expect(await recovered.json()).toMatchObject({
          committed: true, reconciled: true, status: 'completed', snapshotBefore: { fixture: 'before' },
          snapshotAfter: { id: operationId, fixture: 'after' }, hasUndoToken: true, hasRedoInput: true,
        })
      }
      const operationId = randomUUID()
      operations.push(operationId)
      expect((await fixture(request, actor, 'begin', operationId, { fault: 'none', undoable: false })).status()).toBe(200)
      const nonUndoable = await fixture(request, actor, 'read', operationId)
      expect(nonUndoable.status()).toBe(200)
      expect(await nonUndoable.json()).toMatchObject({ committed: true, hasUndoToken: false, hasRedoInput: false })
      await page.goto('/login', { waitUntil: 'networkidle' })
      await expect(page.getByRole('textbox').first()).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath('native-login-desktop.png'), fullPage: true })
      await page.setViewportSize({ width: 390, height: 844 })
      await expect(page.getByRole('textbox').first()).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath('native-login-mobile.png'), fullPage: true })
    } finally {
      await cleanupFixtures(request, actor, operations)
    }
  })

  test('real same-org other actor and wrong organization cannot read or reconcile; command and mode mismatches conflict', async ({ request }) => {
    const owner = await createMinimalRoleUser(request, { features: ['example.todos.manage'], label: '12999-owner', organizations: 'home+other' })
    let other: ScopedActor | null = null
    const operationId = randomUUID()
    try {
      other = await createMinimalRoleUser(request, { features: ['example.todos.manage'], label: '12999-other' })
      expect((await fixture(request, owner, 'begin', operationId)).status()).toBe(503)
      for (const action of ['read', 'reconcile', 'cleanup'] as const) {
        const denied = await fixture(request, other, action, operationId)
        expect(denied.status()).toBe(404)
        expect(await denied.json()).not.toHaveProperty('committed')
        expect((await fixture(request, owner, action, operationId, { organizationId: owner.otherOrgId! })).status()).toBe(404)
      }
      for (const action of ['retry-command', 'retry-mode'] as const) {
        expect((await fixture(request, owner, action, operationId)).status()).toBe(409)
      }
      const unchanged = await fixture(request, owner, 'read', operationId)
      expect(await unchanged.json()).toMatchObject({ committed: true, status: 'domain_committed' })
      const recovered = await fixture(request, owner, 'reconcile', operationId)
      expect(await recovered.json()).toMatchObject({ reconciled: true, committed: true })
    } finally {
      try {
        await cleanupFixtures(request, owner, [operationId])
      } finally {
        await other?.cleanup()
      }
    }
  })

  test('redo recovery rejects a different replay source and preserves the original committed row', async ({ request }) => {
    const actor = await createMinimalRoleUser(request, { features: ['example.todos.manage'], label: '12999-replay' })
    const operationId = randomUUID()
    try {
      expect((await fixture(request, actor, 'begin', operationId, { replay: true })).status()).toBe(503)
      const before = await fixture(request, actor, 'read', operationId)
      expect(await before.json()).toMatchObject({ committed: true, mode: 'redo', status: 'domain_committed' })
      expect((await fixture(request, actor, 'retry-source', operationId)).status()).toBe(409)
      const recovered = await fixture(request, actor, 'reconcile', operationId)
      expect(recovered.status()).toBe(200)
      const result = await recovered.json() as FixtureResponse
      expect(result).toMatchObject({ committed: true, mode: 'redo', reconciled: true, hasUndoToken: true, hasRedoInput: true })
    } finally {
      await cleanupFixtures(request, actor, [operationId])
    }
  })
})
