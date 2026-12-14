import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { createPersonFixture, deleteEntityIfExists, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cleanupRun, createIsolatedErasureOrganization, createScopedUser, getRunDetail, removeFixtures,
  requireTwoPersonErasureApproval,
} from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'configs', 'auth'],
}

type SubjectRef = { kind: 'customers:person'; id: string }
type BatchOutcome = {
  queuedCount: number
  pendingApprovalCount: number
  skippedCount: number
  items: Array<
    | { subject: SubjectRef; status: 'pending_approval' | 'queued'; runId: string }
    | { subject: SubjectRef; status: 'skipped'; code: string }
  >
}

test('TC-DXERASURE-011: batch erasure enforces scope and confirmation and persists each eligible child independently', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createIsolatedErasureOrganization(request, superToken, cleanup)
    const otherOrgId = await createOrganizationFixture(request, superToken, {
      name: `QA Batch Sibling ${randomUUID()}`,
      tenantId: org.tenantId,
    })
    cleanup.unshift(() => deleteOrganizationIfExists(request, superToken, otherOrgId))
    await requireTwoPersonErasureApproval(org.tenantId, cleanup)

    const token = await createScopedUser(request, superToken, org, [
      'data_exit.view',
      'data_exit.subject_anonymize',
      'customers.people.view',
      'customers.people.manage',
      'customers.interactions.view',
      'customers.interactions.manage',
    ], cleanup)
    async function createSubject(lastName: string): Promise<SubjectRef> {
      const id = await createPersonFixture(request, token, {
        firstName: 'Batch',
        lastName,
        displayName: `Batch ${lastName} ${randomUUID()}`,
      })
      cleanup.unshift(() => deletePersonIfExists(request, token, id))
      return { kind: 'customers:person', id }
    }

    const unchanged = await createSubject('First')
    const changed = await createSubject('Changed')
    const sibling = await createSubject('Sibling')
    const batchPath = '/api/data_exit/subjects/erasure/batch'
    const previewPath = `${batchPath}/preview`
    const batch = {
      organizationId: org.id,
      mode: 'anonymize',
      subjects: [unchanged, changed, sibling],
    }
    const invalidConfirmation = { planHash: 'v1.invalidtoken.badsig', confirmationText: 'ANONYMIZE 3 SUBJECTS' }

    for (const forbidden of [
      { ...batch, mode: 'hard_delete' },
      { ...batch, organizationId: otherOrgId },
    ]) {
      const preview = await apiRequest(request, 'POST', previewPath, { token, data: forbidden })
      expect(preview.status()).toBe(403)
      expect(await readJsonSafe(preview)).toMatchObject({ code: 'erasure_forbidden' })
      const submit = await apiRequest(request, 'POST', batchPath, {
        token,
        data: { ...forbidden, ...invalidConfirmation },
      })
      expect(submit.status()).toBe(403)
      expect(await readJsonSafe(submit)).toMatchObject({ code: 'erasure_forbidden' })
    }

    const preview = await apiRequest(request, 'POST', previewPath, { token, data: batch })
    expect(preview.status()).toBe(200)
    const plan = await readJsonSafe<{
      eligibleCount: number
      blockedCount: number
      planHash: string
      confirmationPhrase: string
      items: Array<{ subject: SubjectRef; canApply: boolean }>
    }>(preview)
    expect(plan).toMatchObject({
      eligibleCount: 3,
      blockedCount: 0,
      confirmationPhrase: 'ANONYMIZE 3 SUBJECTS',
      items: batch.subjects.map((subject) => ({ subject, canApply: true })),
    })

    const invalid = await apiRequest(request, 'POST', batchPath, {
      token,
      data: { ...batch, ...invalidConfirmation },
    })
    expect(invalid.status()).toBe(409)
    expect(await readJsonSafe(invalid)).toMatchObject({ code: 'plan_stale' })

    const interactionsPath = '/api/customers/interactions'
    const interaction = await apiRequest(request, 'POST', interactionsPath, {
      token,
      data: {
        entityId: changed.id,
        interactionType: 'note',
        title: 'Independent batch child drift',
        body: 'Added after operator confirmation preview',
        status: 'done',
        occurredAt: new Date().toISOString(),
      },
    })
    expect(interaction.status()).toBe(201)
    const interactionId = expectId((await readJsonSafe<{ id?: string }>(interaction))?.id, 'Expected interaction ID')
    cleanup.unshift(() => deleteEntityIfExists(request, token, interactionsPath, interactionId))

    const confirmedBatch = { ...batch, planHash: plan!.planHash, confirmationText: plan!.confirmationPhrase }
    const submit = await apiRequest(request, 'POST', batchPath, { token, data: confirmedBatch })
    expect(submit.status()).toBe(202)
    const outcome = await readJsonSafe<BatchOutcome>(submit)
    const created = (outcome?.items ?? []).flatMap((item) => item.status === 'skipped' ? [] : [item])
    for (const item of created) cleanup.unshift(() => cleanupRun(request, token, item.runId))
    expect(outcome).toMatchObject({
      queuedCount: 0,
      pendingApprovalCount: 2,
      skippedCount: 1,
      items: [
        { subject: unchanged, status: 'pending_approval', runId: expect.any(String) },
        { subject: changed, status: 'skipped', code: 'plan_stale' },
        { subject: sibling, status: 'pending_approval', runId: expect.any(String) },
      ],
    })
    expect(new Set(created.map((item) => item.runId)).size).toBe(2)
    for (const { runId } of created) {
      const detail = await getRunDetail(request, token, runId)
      expect(detail.status).toBe(200)
      expect(detail.body?.run).toMatchObject({
        id: runId,
        tenantId: org.tenantId,
        organizationId: org.id,
        status: 'pending_approval',
        erasureSummary: { subjectsCount: 1 },
      })
    }

    const overlap = await apiRequest(request, 'POST', batchPath, { token, data: confirmedBatch })
    expect(overlap.status()).toBe(202)
    const duplicateOutcome = await readJsonSafe<BatchOutcome>(overlap)
    for (const item of duplicateOutcome?.items ?? []) {
      if (item.status !== 'skipped') cleanup.unshift(() => cleanupRun(request, token, item.runId))
    }
    expect(duplicateOutcome).toEqual({
      queuedCount: 0,
      pendingApprovalCount: 0,
      skippedCount: 3,
      items: [
        { subject: unchanged, status: 'skipped', code: 'already_in_progress' },
        { subject: changed, status: 'skipped', code: 'plan_stale' },
        { subject: sibling, status: 'skipped', code: 'already_in_progress' },
      ],
    })
    const persistedRuns = await withClient((client) => client.query<{ id: string }>(
      'select id from data_exit_runs where tenant_id = $1 and organization_id = $2 and deleted_at is null',
      [org.tenantId, org.id],
    ))
    expect(persistedRuns.rows.map(({ id }) => id).sort((a, b) => a.localeCompare(b)))
      .toEqual(created.map(({ runId }) => runId).sort((a, b) => a.localeCompare(b)))
  } finally {
    await removeFixtures(cleanup)
  }
})
