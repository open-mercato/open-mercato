import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createExportOrganization, createRun, getRunDetail, readRunArchive, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'customer_accounts', 'audit_logs'],
}

test('TC-PRIVACY-013: all enabled modules report zero notCovered gaps and complete export-then-erasure cleanly', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const email = `privacy.013.${suffix}@example.com`

    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token,
      selectedOrgId: org.id,
      data: { firstName: 'Closure', lastName: 'Subject', displayName: `Closure Subject ${suffix}`, primaryEmail: email },
    })
    expect(personRes.status()).toBe(201)
    const personId = (await readJsonSafe<{ id?: string }>(personRes))?.id ?? ''
    expect(personId).toBeTruthy()

    // 1. Export subject first
    const exportCreated = await createRun(request, token, {
      kind: 'subject',
      organizationId: org.id,
      subjects: [{ kind: 'customers:person', id: personId, maskedLabel: 'C*** S***' }],
      identifiers: [{ kind: 'email', value: email }],
      includeFiles: false,
    })
    expect(exportCreated.status).toBe(202)
    const exportRunId = exportCreated.body!.runId!
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from data_exit_parts where run_id = $1', [exportRunId])
        await c.query('delete from data_exit_run_items where run_id = $1', [exportRunId])
        await c.query('delete from data_exit_runs where id = $1', [exportRunId])
      }),
    )
    const entries = await readRunArchive(request, token, exportRunId)
    expect(entries.size).toBeGreaterThan(0)

    // 2. Preview hard delete — verify zero uncovered platform modules
    const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: {
          subjects: [{ kind: 'customers:person', id: personId }],
          verifiedIdentifiers: [{ kind: 'email', value: email }],
        },
      },
    })
    expect(previewRes.status()).toBe(200)
    const preview = await readJsonSafe<{
      canApply: boolean
      planHash: string
      confirmationPhrase: string
      notCovered: Array<{ moduleId: string; reason: string }>
      classes: Array<{ classId: string; erasePhase: string }>
    }>(previewRes)
    expect(preview?.canApply).toBe(true)
    expect(preview?.notCovered).toEqual([])
    expect(preview?.classes.some((c) => c.erasePhase === 'dependant')).toBe(true)
    expect(preview?.classes.some((c) => c.erasePhase === 'root')).toBe(true)
    expect(preview?.classes.some((c) => c.erasePhase === 'post_erase')).toBe(true)

    // 3. Apply permanent hard deletion
    const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: {
          subjects: [{ kind: 'customers:person', id: personId }],
          verifiedIdentifiers: [{ kind: 'email', value: email }],
        },
        planHash: preview!.planHash,
        confirmationText: preview!.confirmationPhrase,
        reasonCode: 'dsr_art17_request',
      },
    })
    expect(submitRes.status()).toBe(202)
    const { runId } = (await readJsonSafe<{ runId: string }>(submitRes))!
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from data_exit_run_items where run_id = $1', [runId])
        await c.query('delete from data_exit_runs where id = $1', [runId])
      }),
    )

    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, token, runId)).body?.run.status).toBe('completed')

    const certRes = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/certificate`, { token })
    expect(certRes.status()).toBe(200)
    const cert = await readJsonSafe<{ notCovered?: unknown[]; certificateSha256?: string }>(certRes)
    expect(cert?.notCovered ?? []).toEqual([])
    expect(cert?.certificateSha256).toMatch(/^[0-9a-f]{64}$/)
  } finally {
    await removeFixtures(cleanup)
  }
})
