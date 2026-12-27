/**
 * Reference MCP worker for an unambiguous new inquiry. Run one worker per
 * source under the queue's lease. Store the checkpoint durably before returning
 * from save(). Only the human approval console can release a proposed write.
 */
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { isValidPhoneNumber } from '@open-mercato/shared/lib/phone'
import { isValidTimezone } from '@open-mercato/shared/lib/time/wall-time'
import { setTimeout as delay } from 'node:timers/promises'
import { MCP_EFFECT_ID_META, MCP_VERIFICATION_THROTTLED } from '../lib/mcp-effect'

const id = z.string().uuid()
const appointment = z.strictObject({
  ownerUserId: id,
  scheduledAt: z.string().datetime().refine(value => Date.parse(value) % 60_000 === 0, { params: { reason: 'whole_utc_minute_required' } }),
  timezone: z.string().refine(isValidTimezone, { params: { reason: 'iana_timezone_required' } })
    .transform(timeZone => new Intl.DateTimeFormat('en-CA', { timeZone }).resolvedOptions().timeZone),
  interactionType: z.string().trim().min(1).max(100),
  title: z.string().trim().min(1).max(500),
})
const recordedAppointment = appointment.extend({
  id, entityId: id, dealId: id, status: z.string().min(1),
}).strip()
const lead = z.strictObject({
  sourceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/),
  source: z.enum(['form', 'import', 'referral', 'inbox']),
  company: z.string().trim().min(1).max(200),
  firstName: z.string().trim().min(1).max(120),
  lastName: z.string().trim().min(1).max(120),
  email: z.string().email().max(320),
  phone: z.string().trim().max(50).refine(value => isValidPhoneNumber(value)).optional(),
  title: z.string().trim().min(1).max(200),
  pipelineId: id.optional(),
  pipelineStageId: id.optional(),
  followUp: appointment,
})
const step = z.enum(['company', 'person', 'deal', 'followUp', 'handoff'])
const checkpoint = z.strictObject({
  binding: z.string().min(1),
  fingerprint: z.string(),
  receipts: z.partialRecord(step, z.strictObject({
    actionId: id.optional(), recordId: id.optional(), firstInFlightAt: z.number().optional(),
    firstAttemptAt: z.number().int().optional(),
  })),
  followUpFingerprint: z.string().optional(),
  handoffFingerprint: z.string().optional(),
})
const decision = z.object({
  status: z.string(),
  executionResult: z.object({ recordId: id.optional() }).nullish(),
})
// Keep this well inside the deployment's terminal pending-action retention.
// Without a receipt there is no way to distinguish a pruned decision from a
// request that never reached the server.
const LOST_RESPONSE_WINDOW_MS = 15 * 60_000
const matches = z.object({
  people: z.array(z.object({
    id, affiliations: z.array(z.object({ companyId: id, isPrimary: z.boolean() })),
  })),
  companies: z.array(z.unknown()),
  needsReview: z.boolean(),
})
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function appointmentFingerprint({ title, ownerUserId, interactionType, scheduledAt, timezone }: z.output<typeof appointment>) {
  return hash({ title, ownerUserId, interactionType, scheduledAt: new Date(scheduledAt).toISOString(), timezone })
}

export type CrmInquiry = z.input<typeof lead>
export type CrmCheckpoint = z.output<typeof checkpoint>
export type CrmJournal = {
  /** Stable tenant, organization and credential ID. Never pass a credential secret. */
  binding: string
  load: (sourceId: string) => Promise<CrmCheckpoint | null>
  save: (sourceId: string, value: CrmCheckpoint) => Promise<void>
}
type Step = z.infer<typeof step>
/** Map these codes to the consuming application's guidance, never parse localized error text. */
export type CrmLeadReview = { state: 'review'; actionId?: string } & (
  | { reason: 'approval_receipts_unsupported' | 'source_or_identity_changed' }
  | { reason: 'receipt_missing'; step: Step }
  | { reason: 'decision_unresolved'; step: Step; actionId: string; decisionStatus: string }
  | { reason: 'possible_customer_match' | 'possible_contact_match' | 'contact_affiliation_changed' }
  | { reason: 'deal_participants_changed' | 'deal_not_open' | 'win_required' }
  | { reason: 'handoff_changed' | 'handoff_input_required' }
  | {
      reason: 'appointment_input_changed' | 'appointment_not_future' | 'interaction_type_unavailable'
        | 'schedule_conflict' | 'appointment_changed'
      step: 'followUp' | 'handoff'
    }
)

export class CrmToolRefusedError extends Error {
  readonly code = 'crm_tool_refused'

  constructor(readonly tool: string) {
    super('crm_tool_refused')
  }
}

type Outcome =
  | CrmLeadReview
  | { state: 'waiting'; step: Step; actionId: string }
  | { state: 'ready' | 'handed_off' | 'lost'; companyId: string; personId: string; dealId: string; followUpId: string; handoffId?: string }

const throttle = z.object({
  code: z.literal(MCP_VERIFICATION_THROTTLED),
  data: z.object({ retryAfterMs: z.number().int().positive().max(10_000) }),
})

/** Retry only when verification explicitly stopped the call before dispatch. */
export async function callCrmTool(client: Pick<Client, 'callTool'>, params: Parameters<Client['callTool']>[0]) {
  // Concurrent copies can hit both the in-flight and recovery limits.
  // Limit cumulative waiting as well as attempts, even on repeated short waits.
  let waitBudgetMs = 10_000
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.callTool(params)
    } catch (error) {
      const capacity = throttle.safeParse(error)
      if (!capacity.success || attempt >= 5) throw error
      const { retryAfterMs } = capacity.data.data
      if (retryAfterMs > waitBudgetMs) throw error
      waitBudgetMs -= retryAfterMs
      await delay(retryAfterMs)
    }
  }
}

export async function advanceCrmLead(
  client: Pick<Client, 'callTool' | 'getServerCapabilities'>,
  journal: CrmJournal,
  inquiry: CrmInquiry,
  handoff?: z.input<typeof appointment>,
): Promise<Outcome> {
  const capability = client.getServerCapabilities()?.experimental?.[MCP_EFFECT_ID_META]
  if (!z.object({ version: z.literal(1) }).safeParse(capability).success) {
    return { state: 'review', reason: 'approval_receipts_unsupported' }
  }
  const input = lead.parse(inquiry)
  const { sourceId, source } = input
  const fingerprint = hash({ ...input, followUp: { ownerUserId: input.followUp.ownerUserId } })
  const saved = await journal.load(sourceId)
  const state = checkpoint.parse(saved ?? { binding: journal.binding, fingerprint, receipts: {} })
  if (state.binding !== journal.binding || state.fingerprint !== fingerprint) {
    return { state: 'review', reason: 'source_or_identity_changed' }
  }
  if (state.followUpFingerprint && state.followUpFingerprint !== appointmentFingerprint(input.followUp)) {
    return { state: 'review', reason: 'appointment_input_changed', step: 'followUp' }
  }
  const save = () => journal.save(sourceId, structuredClone(state))
  const call = async (name: string, args: Record<string, unknown>, effect?: Step) => {
    const response = await callCrmTool(client, {
      name, arguments: args,
      ...(effect ? { _meta: { [MCP_EFFECT_ID_META]: `${sourceId}.${effect}` } } : {}),
    })
    if (response.isError) throw new CrmToolRefusedError(name)
    if (response.structuredContent) return response.structuredContent
    const text = z.array(z.object({ type: z.literal('text'), text: z.string() })).nonempty().parse(response.content)
    return JSON.parse(text[0].text) as unknown
  }

  async function propose(key: Step, tool: string, args: Record<string, unknown>): Promise<string | Outcome> {
    const current = state.receipts[key]
    if (current?.recordId) return current.recordId
    const receipt = current ?? { firstAttemptAt: Date.now() }
    state.receipts[key] = receipt
    if (!receipt.actionId) {
      const age = Date.now() - (receipt.firstAttemptAt ?? Number.NEGATIVE_INFINITY)
      if (age < 0 || age >= LOST_RESPONSE_WINDOW_MS) {
        return { state: 'review', reason: 'receipt_missing', step: key }
      }
      // Save intent first. If the response is lost, the same effect recovers
      // the original action even if the operator has already decided.
      await save()
      const queued = await call(tool, args, key)
      receipt.actionId = z.object({ pendingActionId: id }).parse(queued).pendingActionId
      await save()
    }
    const actionId = receipt.actionId
    const result = decision.parse(await call('ai_assistant.get_pending_action', { pendingActionId: actionId }))
    if (result.status === 'pending') return { state: 'waiting', step: key, actionId }
    // A claim can be confirmed before execution starts. Keep polling the
    // same action for up to five minutes, including across worker restarts.
    if (result.status === 'executing' || (result.status === 'confirmed' && !result.executionResult)) {
      if (!receipt.firstInFlightAt) {
        receipt.firstInFlightAt = Date.now()
        await save()
      }
      if (Date.now() - receipt.firstInFlightAt < 300_000) return { state: 'waiting', step: key, actionId }
    }
    if (result.status !== 'confirmed' || !result.executionResult?.recordId) {
      return { state: 'review', reason: 'decision_unresolved', step: key, decisionStatus: result.status, actionId }
    }
    receipt.recordId = result.executionResult.recordId
    await save()
    return receipt.recordId
  }

  const checkMatches = async (companyId?: string) => matches.parse(await call('customers.match_lead', {
    email: input.email, phone: input.phone, ...(companyId ? { companyId } : {}),
  }))
  const possibleCustomer = (result: z.output<typeof matches>) =>
    result.needsReview || result.people.length > 0 || result.companies.length > 0
  if (!state.receipts.company) {
    const result = await checkMatches()
    const accounts = z.object({ total: z.number(), items: z.array(z.unknown()), totalIsCapped: z.boolean() })
      .parse(await call('customers.list_companies', { q: input.company, limit: 2 }))
    if (possibleCustomer(result) || accounts.totalIsCapped || accounts.total || accounts.items.length) {
      return { state: 'review', reason: 'possible_customer_match' }
    }
  }

  const ownerUserId = input.followUp.ownerUserId
  const companyId = await propose('company', 'customers.create_company', { displayName: input.company, ownerUserId, source })
  if (typeof companyId !== 'string') return companyId
  // Another source may have created this contact during company review.
  // An existing intent must recover its own receipt before matching again.
  if (!state.receipts.person && possibleCustomer(await checkMatches(companyId))) {
    return { state: 'review', reason: 'possible_contact_match' }
  }
  const personId = await propose('person', 'customers.create_person', {
    firstName: input.firstName, lastName: input.lastName, primaryEmail: input.email,
    primaryPhone: input.phone, companyEntityId: companyId, ownerUserId, source,
  })
  if (typeof personId !== 'string') return personId
  const contact = await checkMatches(companyId)
  const [person] = contact.people
  if (contact.needsReview || contact.companies.length || contact.people.length !== 1 || person?.id !== personId ||
      !person.affiliations.some(link => link.companyId === companyId && link.isPrimary)) {
    return { state: 'review', reason: 'contact_affiliation_changed' }
  }
  const dealId = await propose('deal', 'customers.create_deal', {
    title: input.title, source, ownerUserId, companyIds: [companyId], personIds: [personId],
    primaryPersonEntityId: personId, pipelineId: input.pipelineId, pipelineStageId: input.pipelineStageId,
  })
  if (typeof dealId !== 'string') return dealId

  async function verifyWork(interactionId: string, fingerprint?: string) {
    const current = recordedAppointment.safeParse(await call('customers.get_interaction', { interactionId }))
    return current.success && current.data.id === interactionId && current.data.entityId === personId &&
      current.data.dealId === dealId && !['canceled', 'cancelled'].includes(current.data.status) &&
      appointmentFingerprint(current.data) === fingerprint
  }
  async function schedule(key: 'followUp' | 'handoff', details: z.output<typeof appointment>): Promise<string | Outcome> {
    if (!state.receipts[key]) {
      const { scheduledAt, timezone, ownerUserId, interactionType } = details
      if (Date.parse(scheduledAt) <= Date.now()) {
        return { state: 'review', reason: 'appointment_not_future', step: key }
      }
      const settings = z.object({ types: z.array(z.object({ key: z.string() })) })
        .parse(await call('customers.get_interaction_settings', {}))
      if (!settings.types.some(type => type.key === interactionType)) {
        return { state: 'review', reason: 'interaction_type_unavailable', step: key }
      }
      const conflicts = z.object({ hasConflicts: z.boolean() })
        .parse(await call('customers.check_interaction_conflicts', { ownerUserId, scheduledAt, timezone }))
      if (conflicts.hasConflicts) return { state: 'review', reason: 'schedule_conflict', step: key }
    }
    if (key === 'followUp') state.followUpFingerprint = appointmentFingerprint(details)
    else state.handoffFingerprint = appointmentFingerprint(details)
    const result = await propose(key, 'customers.schedule_interaction', {
      ...details, personId, dealId, requiredDealState: key === 'handoff' ? 'won' : 'open',
    })
    if (typeof result === 'string' && !await verifyWork(result, appointmentFingerprint(details))) {
      return { state: 'review', reason: 'appointment_changed', step: key }
    }
    return result
  }
  const current = z.object({
    found: z.literal(true), linkedPersonIds: z.array(id), linkedCompanyIds: z.array(id),
    deal: z.object({ id, closureOutcome: z.string().nullish(), status: z.string(), closedAt: z.string().nullish() }),
  }).safeParse(await call('customers.get_deal', { dealId }))
  if (!current.success || current.data.deal.id !== dealId || !current.data.linkedPersonIds.includes(personId) ||
      !current.data.linkedCompanyIds.includes(companyId)) {
    return { state: 'review', reason: 'deal_participants_changed' }
  }
  const history = current.data.deal
  if (!state.receipts.followUp && (history.closureOutcome || history.closedAt || !['open', 'in_progress'].includes(history.status))) {
    return { state: 'review', reason: 'deal_not_open' }
  }
  const followUpId = await schedule('followUp', input.followUp)
  if (typeof followUpId !== 'string') return followUpId
  const records = { companyId, personId, dealId, followUpId }
  if (history.closureOutcome === 'lost') return { state: 'lost', ...records }
  if (!handoff) {
    const handoffId = state.receipts.handoff?.recordId
    if (handoffId) {
      if (history.closureOutcome !== 'won' || !await verifyWork(handoffId, state.handoffFingerprint)) {
        return { state: 'review', reason: 'handoff_changed' }
      }
      return { state: 'handed_off', ...records, handoffId }
    }
    if (state.receipts.handoff) return {
      state: 'review', actionId: state.receipts.handoff.actionId, reason: 'handoff_input_required',
    }
    return { state: 'ready', ...records }
  }
  const instructions = appointment.parse(handoff)
  if (state.handoffFingerprint && state.handoffFingerprint !== appointmentFingerprint(instructions)) {
    return { state: 'review', reason: 'appointment_input_changed', step: 'handoff' }
  }
  if (history.closureOutcome !== 'won') return { state: 'review', reason: 'win_required' }
  const handoffId = await schedule('handoff', instructions)
  return typeof handoffId === 'string' ? { state: 'handed_off', ...records, handoffId } : handoffId
}
