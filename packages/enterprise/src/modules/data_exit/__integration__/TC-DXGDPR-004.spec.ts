import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createExportOrganization, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'audit_logs'],
}

test('TC-DXGDPR-004: no-match lookup logs DSR audit entry without raw identifier value and renders UI empty state', async ({
  page,
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const organization = await createExportOrganization(request, token)
    cleanup.unshift(organization.remove)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const missingEmail = `nobody.gdpr.${suffix}@example.com`

    const resolveRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/resolve', {
      token,
      data: {
        organizationId: organization.id,
        identifiers: [{ kind: 'email', value: missingEmail }],
      },
    })
    expect(resolveRes.status()).toBe(200)
    const resolved = await readJsonSafe<{ subjects: unknown[]; unmatchedKinds: string[] }>(resolveRes)
    expect(resolved?.subjects).toEqual([])
    expect(resolved?.unmatchedKinds).toContain('email')

    // Verify DSR audit log row exists via decrypted audit-logs API and NEVER stores the raw email
    const auditApiRes = await apiRequest(
      request,
      'GET',
      `/api/audit_logs/audit-logs/actions?resourceKind=data_exit.subject_export&organizationId=${organization.id}`,
      { token },
    )
    expect(auditApiRes.status(), 'GET /api/audit_logs/audit-logs/actions should succeed').toBe(200)
    const auditBody = await readJsonSafe<{
      items?: Array<{
        id: string
        commandId?: string
        resourceKind?: string
        context?: Record<string, unknown> | null
        contextJson?: Record<string, unknown> | null
      }>
    }>(auditApiRes)
    const resolveLog = (auditBody?.items ?? []).find((item) => item.commandId === 'data_exit.subject.resolve')
    expect(resolveLog, 'Expected decrypted data_exit.subject.resolve audit entry').toBeTruthy()
    const logContext = resolveLog?.context ?? resolveLog?.contextJson ?? {}
    expect(logContext).toMatchObject({
      identifierKinds: ['email'],
      subjectCount: 0,
    })
    expect(JSON.stringify(auditBody?.items ?? [])).not.toContain(missingEmail)

    cleanup.unshift(() =>
      withClient((client) =>
        client.query(`delete from action_logs where organization_id = $1 and resource_kind = 'data_exit.subject_export'`, [
          organization.id,
        ]),
      ),
    )

    // Verify UI empty state
    await login(page, 'superadmin')
    await page.goto('/backend/config/data-exit/subject', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('subject-identifier-value')).toBeVisible()

    await page.getByTestId('subject-organization-select').click()
    await page.getByRole('option', { name: organization.name }).click()

    await page.getByTestId('subject-identifier-value').fill(missingEmail)
    await page.getByTestId('subject-dry-run-button').click()

    await expect(page.getByTestId('subject-empty-state')).toBeVisible()
    await expect(page.getByTestId('subject-empty-state')).toContainText(
      'No enabled module holds data for this identifier',
    )
    await expect(page.getByTestId('subject-export-button')).toHaveCount(0)
  } finally {
    await removeFixtures(cleanup)
  }
})
