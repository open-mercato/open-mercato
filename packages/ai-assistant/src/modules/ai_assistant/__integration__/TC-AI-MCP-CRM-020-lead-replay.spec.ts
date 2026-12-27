import { test, expect, type APIRequestContext } from '@playwright/test'
import { z } from 'zod'
import { MCP_EFFECT_ID_META } from '../lib/mcp-effect'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { createRoleFixture, deleteRoleIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteEntityIfExists, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { advanceCrmLead, callCrmTool, type CrmInquiry, type CrmCheckpoint, type CrmJournal } from '../examples/crm-lead'
import {
  ACTIONS_PATH, createScopedUser, deleteScopedUser, readPendingAction, uniqueStamp, type ScopedUserFixture,
} from './helpers/mcpFixtures'
import { deletePendingActionInDb, resolveIntegrationMcpMutationMode } from './helpers/aiAssistantFixtures'

export const integrationMeta = {
  description: 'Supervised CRM lead over stdio with a lost response and an independent reviewer',
  dependsOnModules: ['customers', 'api_keys', 'audit_logs'],
}

const grants = [
  'ai_assistant.view', 'customers.people.view', 'customers.people.manage',
  'customers.companies.view', 'customers.companies.manage', 'customers.deals.view',
  'customers.deals.manage', 'customers.pipelines.view',
  'customers.interactions.view', 'customers.interactions.manage',
]

async function connectWorker(secret: string, locale: 'en' | 'pl' = 'en') {
  const client = new Client({ name: 'crm-integration-worker', version: '1' })
  const env = Object.fromEntries(Object.entries(process.env)
    .filter((pair): pair is [string, string] => typeof pair[1] === 'string'))
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['scripts/mercato-cli.mjs', 'ai_assistant', 'mcp:serve', '--mutation-mode', 'approval'],
    cwd: resolveAppRoot(),
    env: { ...env, OPEN_MERCATO_API_KEY: secret, OM_FORCE_LOCALE: locale, OM_LOG_DESTINATION: 'stderr' },
    stderr: 'ignore',
  })
  try {
    // A cold worker loads every generated module before answering initialize.
    await test.step('Initialize the stdio worker', () => client.connect(transport, { timeout: 120_000 }))
    return client
  } catch (error) {
    await transport.close()
    throw error
  }
}

async function crmRows(request: APIRequestContext, token: string, route: string) {
  const response = await apiRequest(request, 'GET', `/api/customers/${route}`, { token })
  expect(response.status(), route).toBe(200)
  const body = await readJsonSafe<{ items: Array<Record<string, unknown>> }>(response)
  expect(body?.items, route).toHaveLength(1)
  return body!.items[0]
}

test('TC-AI-MCP-CRM-020: replay one approved inquiry after a lost stdio response', async ({ request }) => {
  test.skip(resolveIntegrationMcpMutationMode() !== 'approval', 'requires approval mode')
  const admin = await getAuthToken(request, 'admin')
  const scope = getTokenScope(admin)
  const stamp = uniqueStamp()
  const lead: CrmInquiry = {
    source: 'form', sourceId: `form.${stamp}`, company: `Account ${stamp}`, title: `Inquiry ${stamp}`,
    firstName: 'Alex', lastName: `Example ${stamp}`, email: `crm-${stamp}@example.com`,
    followUp: {
      ownerUserId: scope.userId, timezone: 'UTC', interactionType: 'call', title: `Qualify ${stamp}`,
      scheduledAt: new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 7 * 86400_000).toISOString(),
    },
  }
  let worker: Client | undefined
  let approver: ScopedUserFixture | null = null
  let roleId: string | null = null
  const keyIds: string[] = []
  let saved: CrmCheckpoint | null = null
  const actions = new Set<string>()
  const created = new Map<string, string>()
  let lost: string | undefined
  try {
    roleId = await createRoleFixture(request, admin, { name: `CRM inquiry agent ${stamp}` })
    await setRoleAclFeatures(request, admin, { roleId, features: grants, organizations: null })
    const createWorkerKey = async (label: string) => {
      const response = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token: admin, data: { organizationId: scope.organizationId, roles: [roleId], name: `CRM ${label} ${stamp}` },
      })
      expect(response.ok()).toBeTruthy()
      const key = await readJsonSafe<{ id: string; secret: string }>(response)
      if (!key?.id || !key.secret) throw new Error('Test worker key unavailable')
      keyIds.push(key.id)
      return key
    }
    const key = await createWorkerKey('worker')
    approver = await createScopedUser(request, admin, {
      label: 'crm-approver', features: [...grants, 'ai_assistant.pending_actions.approve'],
    })
    lead.followUp.ownerUserId = approver.userId
    const reviewer = approver.token
    const journal: CrmJournal = {
      binding: [scope.tenantId, scope.organizationId, key.id].join('/'),
      load: async () => structuredClone(saved),
      save: async (_, state) => {
        for (const receipt of Object.values(state.receipts)) if (receipt?.actionId) actions.add(receipt.actionId)
        if (!lost && state.receipts.company?.actionId) {
          lost = state.receipts.company.actionId
          throw new Error('Simulated worker interruption')
        }
        saved = structuredClone(state)
      },
    }
    const approve = async (step: string, actionId: string) => {
      const current = await readPendingAction(request, reviewer, actionId)
      expect(current.body?.status).toBe('pending')
      const confirm = await apiRequest(request, 'POST', `${ACTIONS_PATH}/${actionId}/confirm`, {
        token: reviewer, data: {},
      })
      const body = await readJsonSafe<{
        ok?: boolean; code?: string; pendingAction?: { status?: string; executionResult?: { recordId?: string } }
      }>(confirm)
      expect(confirm.status(), `${step} confirmation failed (${body?.code})`).toBe(200)
      expect(body?.ok).toBe(true)
      if (body?.pendingAction?.executionResult?.recordId) created.set(step, body.pendingAction.executionResult.recordId)
    }

    worker = await connectWorker(key.secret)
    await expect(advanceCrmLead(worker, journal, lead)).rejects.toThrow('Simulated worker interruption')
    if (!lost) throw new Error('No action to recover')
    await worker.close()
    worker = undefined
    // The second worker has the same owner, organization and role. Its key
    // still cannot read the first worker's pending decision or its result.
    const other = await connectWorker((await createWorkerKey('other')).secret)
    const checkOther = async () => {
      const result = await callCrmTool(other, {
        name: 'ai_assistant.get_pending_action', arguments: { pendingActionId: lost },
      })
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result.content)).not.toContain(lead.company)
    }
    try {
      await checkOther()
      await approve('company', lost)
      await checkOther()
    } finally {
      await other.close()
    }
    worker = await connectWorker(key.secret, 'pl')
    for (const step of ['person', 'deal', 'followUp']) {
      const outcome = await advanceCrmLead(worker, journal, lead)
      expect(outcome).toMatchObject({ state: 'waiting', step })
      if (outcome.state !== 'waiting') throw new Error('Expected human review')
      await approve(step, outcome.actionId)
    }
    const ready = await advanceCrmLead(worker, journal, lead)
    if (ready.state !== 'ready') throw new Error(`Inquiry stopped at ${ready.state}`)
    expect(await advanceCrmLead(worker, journal, lead)).toEqual(ready)
    expect(actions.size).toBe(4)
    for (const [step, recordId] of Object.entries({
      company: ready.companyId, person: ready.personId, deal: ready.dealId, followUp: ready.followUpId,
    })) created.set(step, recordId)

    const company = await crmRows(request, admin, `companies?search=${encodeURIComponent(lead.company)}`)
    const person = await crmRows(request, admin, `people?search=${encodeURIComponent(lead.email)}`)
    expect(person.primary_email ?? person.primaryEmail).toBe(lead.email)
    // The restarted worker uses Polish. A duplicate link must be refused
    // during preview with actionable guidance and no new approval.
    const duplicateLink = await callCrmTool(worker, {
      name: 'customers.manage_person_company_link',
      arguments: { action: 'link', personId: ready.personId, companyId: ready.companyId },
    })
    expect(duplicateLink.isError).toBe(true)
    const [refusal] = z.array(z.object({ type: z.literal('text'), text: z.string() })).nonempty().parse(duplicateLink.content)
    expect(JSON.parse(refusal.text)).toMatchObject({
      code: 'EXECUTION_ERROR', error: 'Ta firma jest już powiązana z tą osobą.',
    })

    const link = await crmRows(request, admin, `people/${ready.personId}/companies`)
    const deal = await crmRows(request, admin, `deals?search=${encodeURIComponent(lead.title)}`)
    const task = await crmRows(request, admin, `interactions?dealId=${ready.dealId}`)
    expect(company.id).toBe(ready.companyId)
    expect(person.id).toBe(ready.personId)
    expect(link).toMatchObject({ companyId: ready.companyId, isPrimary: true })
    expect(deal.id).toBe(ready.dealId)
    expect(task).toMatchObject({ id: ready.followUpId, ownerUserId: approver.userId, scheduledAt: lead.followUp.scheduledAt })
    const logs = await apiRequest(request, 'GET', `/api/audit_logs/audit-logs/actions?resourceId=${ready.dealId}`, { token: admin })
    const audit = await readJsonSafe<{ items: Array<{ context?: { correlation?: { pendingActionId?: string } } }> }>(logs)
    const dealAction = (await journal.load(lead.sourceId))?.receipts.deal?.actionId
    expect(dealAction).toBeTruthy()
    expect(audit?.items.some(item => item.context?.correlation?.pendingActionId === dealAction)).toBe(true)

    // A scheduled call must not count as a past contact. Finish it through the
    // approval channel, then reconcile the selected deal against the CRM.
    const connected = worker
    const tool = async (name: string, args: Record<string, unknown>, effect?: string) => {
      const result = await callCrmTool(connected, {
        name: `customers.${name}`, arguments: args,
        ...(effect ? { _meta: { [MCP_EFFECT_ID_META]: `${lead.sourceId}.${effect}` } } : {}),
      })
      expect(result.isError, name).not.toBe(true)
      if (result.structuredContent) return result.structuredContent as Record<string, unknown>
      const [part] = z.array(z.object({ text: z.string() })).nonempty().parse(result.content)
      return JSON.parse(part.text) as Record<string, unknown>
    }
    const change = async (name: string, args: Record<string, unknown>, effect: string) => {
      const queued = await tool(name, args, effect)
      const actionId = z.string().uuid().parse(queued.pendingActionId)
      actions.add(actionId)
      await approve(effect, actionId)
      expect(await tool(name, args, effect)).toMatchObject({ pendingActionId: actionId, replayed: true })
    }
    // A different source with the same address must find the contact even when
    // the underlying primary_email column contains ciphertext.
    expect(await tool('match_lead', { email: lead.email.toUpperCase(), companyId: ready.companyId })).toMatchObject({
      people: [{ id: ready.personId, matchedBy: ['email'], matchesCompany: true }],
      companies: [], needsReview: false,
    })
    expect(await tool('list_people', { companyId: ready.companyId, limit: 1 })).toMatchObject({
      items: [{ id: ready.personId }], total: 1, totalIsCapped: false,
    })
    const selection = { dealIds: [ready.dealId] }
    expect(await tool('aggregate_deals', selection)).toMatchObject({ totalMatched: 1 })
    expect(await tool('analyze_deals', selection)).toMatchObject({ totalAnalyzed: 1, stalledCount: 1 })
    const occurredAt = new Date(Date.now() - 60_000).toISOString()
    await change('complete_interaction', { interactionId: ready.followUpId, occurredAt }, 'completed')
    const contacted = await crmRows(request, admin, `deals?search=${encodeURIComponent(lead.title)}`)
    expect(contacted.last_contacted_at ?? contacted.lastContactedAt).toBe(occurredAt)
    expect(await tool('analyze_deals', selection)).toMatchObject({
      totalAnalyzed: 1, stalledCount: 0, deals: [{ id: ready.dealId, lastContactedAt: occurredAt }],
    })
    await change('update_deal_stage', { dealId: ready.dealId, toStage: 'won', closureOutcome: 'won' }, 'won')
    expect(await tool('get_deal_history', { dealId: ready.dealId })).toMatchObject({ dealId: ready.dealId, closureOutcome: 'won' })
    expect(await tool('analyze_deals', selection)).toMatchObject({ totalAnalyzed: 0 })
    const handoff = {
      ...lead.followUp, ownerUserId: scope.userId, title: `Onboard ${stamp}`, interactionType: 'task',
      scheduledAt: new Date(Date.parse(lead.followUp.scheduledAt) + 86400_000).toISOString(),
    }
    const proposed = await advanceCrmLead(worker, journal, lead, handoff)
    expect(proposed).toMatchObject({ state: 'waiting', step: 'handoff' })
    if (proposed.state !== 'waiting') throw new Error('Expected handoff approval')
    await approve('handoff', proposed.actionId)
    const handedOff = await advanceCrmLead(worker, journal, lead, handoff)
    if (handedOff.state !== 'handed_off' || !handedOff.handoffId) throw new Error('Missing handoff')
    created.set('handoff', handedOff.handoffId)
    expect(await advanceCrmLead(worker, journal, lead, handoff)).toEqual(handedOff)
    const onboarding = await crmRows(request, admin, `interactions?dealId=${ready.dealId}&interactionType=task`)
    expect(onboarding).toMatchObject({ id: handedOff.handoffId, ownerUserId: scope.userId, scheduledAt: handoff.scheduledAt })
    expect(actions.size).toBe(7)

    // Two deliveries of the same event must share one decision. A conflicting
    // replay must never replace it, including after the operator declines.
    const args = { displayName: `Declined ${stamp}` }
    const attempts = await Promise.all([tool('create_company', args, 'decline'), tool('create_company', args, 'decline')])
    const ids = attempts.map(result => z.string().uuid().parse(result.pendingActionId))
    for (const id of ids) actions.add(id)
    expect(ids[0]).toBe(ids[1])
    expect(attempts.filter(result => result.replayed)).toHaveLength(1)
    const cancel = await apiRequest(request, 'POST', `${ACTIONS_PATH}/${ids[0]}/cancel`, {
      token: reviewer, data: { reason: 'Duplicate inquiry' },
    })
    expect(cancel.status()).toBe(200)
    const [same, different] = await Promise.all([
      tool('create_company', args, 'decline'),
      callCrmTool(connected, {
        name: 'customers.create_company', arguments: { displayName: `Different ${stamp}` },
        _meta: { [MCP_EFFECT_ID_META]: `${lead.sourceId}.decline` },
      }),
    ])
    expect(same).toMatchObject({ pendingActionId: ids[0], replayed: true, status: 'cancelled' })
    expect(different.isError).toBe(true)
    const declined = await apiRequest(request, 'GET', `/api/customers/companies?search=${encodeURIComponent(args.displayName)}`, { token: admin })
    expect(declined.status()).toBe(200)
    expect((await readJsonSafe<{ items: unknown[] }>(declined))?.items).toHaveLength(0)
  } finally {
    await worker?.close()
    for (const id of actions) await deletePendingActionInDb(id)
    await deleteEntityIfExists(request, admin, '/api/customers/interactions', created.get('handoff') ?? null)
    await deleteEntityIfExists(request, admin, '/api/customers/interactions', created.get('followUp') ?? null)
    await deleteEntityIfExists(request, admin, '/api/customers/deals', created.get('deal') ?? null)
    await deletePersonIfExists(request, admin, created.get('person') ?? null)
    await deleteEntityIfExists(request, admin, '/api/customers/companies', created.get('company') ?? null)
    for (const id of keyIds) await deleteEntityIfExists(request, admin, '/api/api_keys/keys', id)
    await deleteRoleIfExists(request, admin, roleId)
    await deleteScopedUser(request, admin, approver)
  }
})
