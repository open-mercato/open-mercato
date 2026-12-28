import { randomInt, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = {
  dependsOnModules: ['agent_orchestrator', 'customers'],
}

/**
 * TC-AGENT-14354-process-outcome-column-ui: browser UI coverage for the
 * Outcome column on `/backend/processes` and `ProcessOutcomeLink` click
 * propagation handling.
 *
 * Verifies:
 * - the `Outcome` column header renders and is non-sortable;
 * - a process row whose outcome belongs to a registered module (`customers:company`)
 *   renders a `<a data-testid="process-outcome">` link whose click navigates to
 *   `/backend/customers/companies/<id>` without triggering the table's row click;
 * - a process row whose outcome has no resolvable route renders a plain-text
 *   `<span data-testid="process-outcome">` whose click bubbles to row navigation
 *   (`/backend/processes/<id>`);
 * - a process row without an outcome renders `—`.
 */

async function insertProcessInstanceFixture(params: {
  tenantId: string
  organizationId: string
  subjectLabel: string
  subjectType: string
  status: string
  outcomeType: string | null
  outcomeId: string | null
  outcomeLabel: string | null
  openedAt: Date
}): Promise<{ id: string; workflowInstanceId: string }> {
  const id = randomUUID()
  const workflowInstanceId = randomUUID()
  await withClient(async (client) => {
    await client.query(
      `insert into process_instances
         (id, tenant_id, organization_id, workflow_instance_id, subject_type, subject_label, status, current_stage,
          outcome_type, outcome_id, outcome_label, opened_at, completed_at, last_activity_at,
          created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'Done', $8, $9, $10, $11, $11, $11, $11, $11)`,
      [
        id,
        params.tenantId,
        params.organizationId,
        workflowInstanceId,
        params.subjectType,
        params.subjectLabel,
        params.status,
        params.outcomeType,
        params.outcomeId,
        params.outcomeLabel,
        params.openedAt,
      ],
    )
  })
  return { id, workflowInstanceId }
}

async function deleteProcessInstancesByIds(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from process_instances where id = any($1::uuid[])', [ids])
  })
}

test.describe('TC-AGENT-14354: processes list Outcome column UI', () => {
  test('renders non-sortable Outcome column and isolates linked outcome clicks from row navigation', async ({
    page,
    request,
  }) => {
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const searchPrefix = `TC14354-${stamp}`
    let adminToken: string | null = null
    let actor: ScopedActor | null = null
    let companyId: string | null = null
    const processInstanceIds: string[] = []

    try {
      adminToken = await getAuthToken(request, 'admin')
      actor = await createMinimalRoleUser(request, {
        features: [
          'agent_orchestrator.processes.view',
          'agent_orchestrator.agents.view',
          'customers.companies.view',
        ],
        label: 'process-outcome-ui',
      })

      const companyName = `QA Outcome Company ${stamp}`
      companyId = await createCompanyFixture(request, adminToken, companyName)

      const unlinkedLabel = `External Ticket #${stamp}`
      const linkedSubject = `${searchPrefix}-LINKED`
      const unlinkedSubject = `${searchPrefix}-UNLINKED`
      const nullSubject = `${searchPrefix}-NONE`

      const now = Date.now()
      const linkedProcess = await insertProcessInstanceFixture({
        tenantId: actor.tenantId,
        organizationId: actor.homeOrgId,
        subjectType: 'Deal',
        subjectLabel: linkedSubject,
        status: 'completed',
        outcomeType: 'customers:company',
        outcomeId: companyId,
        outcomeLabel: companyName,
        openedAt: new Date(now + 3000),
      })
      const unlinkedProcess = await insertProcessInstanceFixture({
        tenantId: actor.tenantId,
        organizationId: actor.homeOrgId,
        subjectType: 'Ticket',
        subjectLabel: unlinkedSubject,
        status: 'completed',
        outcomeType: 'external_peer:ticket',
        outcomeId: `ext-${stamp}`,
        outcomeLabel: unlinkedLabel,
        openedAt: new Date(now + 2000),
      })
      const nullProcess = await insertProcessInstanceFixture({
        tenantId: actor.tenantId,
        organizationId: actor.homeOrgId,
        subjectType: 'Check',
        subjectLabel: nullSubject,
        status: 'completed',
        outcomeType: null,
        outcomeId: null,
        outcomeLabel: null,
        openedAt: new Date(now + 1000),
      })
      processInstanceIds.push(linkedProcess.id, unlinkedProcess.id, nullProcess.id)

      await actor.openSession(page, { locale: 'en' })
      await page.goto('/backend/processes', { waitUntil: 'domcontentloaded' })

      const searchInput = page.getByRole('main').getByRole('searchbox')
      await expect(searchInput).toBeVisible({ timeout: 15_000 })
      await searchInput.fill(searchPrefix)

      const outcomeHeader = page.getByRole('columnheader', { name: 'Outcome', exact: true })
      await expect(outcomeHeader).toBeVisible({ timeout: 15_000 })
      await expect(outcomeHeader.getByRole('button')).toHaveCount(0)

      const linkedRow = page.getByRole('row', { name: new RegExp(linkedSubject) })
      const unlinkedRow = page.getByRole('row', { name: new RegExp(unlinkedSubject) })
      const nullRow = page.getByRole('row', { name: new RegExp(nullSubject) })

      await expect(linkedRow).toBeVisible({ timeout: 15_000 })
      await expect(unlinkedRow).toBeVisible()
      await expect(nullRow).toBeVisible()

      // Linked outcome renders as an anchor pointing to the customer company record.
      const linkedOutcome = linkedRow.getByTestId('process-outcome')
      await expect(linkedOutcome).toHaveRole('link')
      await expect(linkedOutcome).toHaveAttribute('href', `/backend/customers/companies/${companyId}`)
      await expect(linkedOutcome).toContainText(companyName)

      // Unlinked outcome renders as plain text (no link).
      const unlinkedOutcome = unlinkedRow.getByTestId('process-outcome')
      await expect(unlinkedOutcome).toBeVisible()
      await expect(unlinkedRow.getByRole('link', { name: unlinkedLabel })).toHaveCount(0)
      await expect(unlinkedOutcome).toContainText(unlinkedLabel)

      // Null outcome renders `—` in the Outcome cell.
      await expect(nullRow.getByTestId('process-outcome')).toHaveCount(0)
      await expect(nullRow.getByRole('cell', { name: '—' }).first()).toBeVisible()

      // Clicking the linked outcome navigates to the target record, NOT to /backend/processes/[id].
      await linkedOutcome.click()
      await expect(page).toHaveURL(new RegExp(`/backend/customers/companies/${companyId}(?:[/?#]|$)`), {
        timeout: 15_000,
      })

      // Returning to /backend/processes and clicking the plain-text outcome opens the process detail page.
      await page.goto('/backend/processes', { waitUntil: 'domcontentloaded' })
      await expect(searchInput).toBeVisible({ timeout: 15_000 })
      await searchInput.fill(searchPrefix)
      await expect(unlinkedRow).toBeVisible({ timeout: 15_000 })
      await unlinkedRow.getByTestId('process-outcome').click()
      await expect(page).toHaveURL(
        new RegExp(`/backend/processes/${unlinkedProcess.workflowInstanceId}(?:[/?#]|$)`),
        { timeout: 15_000 },
      )
    } finally {
      await deleteProcessInstancesByIds(processInstanceIds).catch(() => {})
      if (adminToken && companyId) {
        await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId).catch(() => {})
      }
      if (actor) await actor.cleanup().catch(() => {})
    }
  })
})
