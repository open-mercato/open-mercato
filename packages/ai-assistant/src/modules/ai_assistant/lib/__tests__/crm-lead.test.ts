import { randomUUID } from 'node:crypto'
import { advanceCrmLead, callCrmTool, type CrmCheckpoint, type CrmInquiry, type CrmJournal } from '../../examples/crm-lead'
import { MCP_EFFECT_ID_META, MCP_VERIFICATION_THROTTLED, mcpEffectCapabilities } from '../mcp-effect'

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-27T09:00:00Z'))
})
afterEach(() => { jest.restoreAllMocks() })

const inquiry: CrmInquiry = {
  sourceId: 'referral.101', source: 'referral', company: 'Example',
  firstName: 'Alex', lastName: 'Test', email: 'alex@example.invalid', title: 'Inquiry',
  followUp: {
    title: 'Qualify inquiry', ownerUserId: randomUUID(), scheduledAt: '2027-03-22T09:00:00Z',
    timezone: 'Europe/Warsaw', interactionType: 'task',
  },
}

function fixture() {
  let saved: CrmCheckpoint | null = null
  const journal: CrmJournal = {
    binding: 'tenant.org.worker',
    load: async () => structuredClone(saved),
    save: async (_, data) => { saved = structuredClone(data) },
  }
  const effects = new Map<string, { actionId: string; recordId: string; name: string; args: Record<string, unknown> }>()
  const control = {
    failOnce: false, status: 'confirmed', match: false, conflict: false, outcome: 'open',
    capability: 'approval', missingResult: false, interaction: {} as Record<string, unknown>,
    primary: true, personLinked: true, companyLinked: true,
  }
  const dispatch = jest.fn(async ({ name, arguments: args = {}, _meta }: {
    name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown>
  }) => {
    switch (name) {
      case 'customers.match_lead': {
        const person = effects.get('referral.101.person')
        return {
          people: person ? [{ id: person.recordId, affiliations: [{
            companyId: person.args.companyEntityId, isPrimary: control.primary,
          }] }] : [],
          companies: [], needsReview: control.match,
        }
      }
      case 'customers.list_companies': return { items: [], total: 0, totalIsCapped: false }
      case 'customers.get_interaction_settings': return { types: [{ key: 'task' }] }
      case 'customers.check_interaction_conflicts': return { hasConflicts: control.conflict }
      case 'customers.get_interaction': {
        const work = [...effects.values()].find(value => value.recordId === args.interactionId)
        if (!work) throw new Error('Unrecognized interaction')
        return {
          ...work.args, id: work.recordId, entityId: work.args.personId, status: 'planned',
          scheduledAt: new Date(String(work.args.scheduledAt)).toISOString(), ...control.interaction,
        }
      }
      case 'customers.get_deal': return {
        found: true,
        deal: { id: args.dealId, status: control.outcome, closureOutcome: control.outcome === 'open' ? null : control.outcome },
        linkedPersonIds: control.personLinked ? effects.get('referral.101.deal')?.args.personIds : [],
        linkedCompanyIds: control.companyLinked ? effects.get('referral.101.deal')?.args.companyIds : [],
      }
      case 'ai_assistant.get_pending_action': {
        const action = [...effects.values()].find(value => value.actionId === args.pendingActionId)
        if (!action) throw new Error('Unrecognized action')
        return { status: control.status, executionResult: control.missingResult ? null : { recordId: action.recordId } }
      }
      default: {
        const key = _meta?.[MCP_EFFECT_ID_META]
        if (typeof key !== 'string') throw new Error('Missing effect ID')
        const effect = effects.get(key) ?? { actionId: randomUUID(), recordId: randomUUID(), name, args }
        effects.set(key, effect)
        if (control.failOnce) {
          control.failOnce = false
          throw new Error('Worker interrupted after commit')
        }
        return { pendingActionId: effect.actionId }
      }
    }
  })
  const client: Parameters<typeof advanceCrmLead>[0] = {
    getServerCapabilities: () => mcpEffectCapabilities(control.capability),
    callTool: async request => ({
      content: [{ type: 'text', text: JSON.stringify(await dispatch(request)) }],
    }),
  }
  const run = (input = inquiry, handoff?: CrmInquiry['followUp']) => advanceCrmLead(client, journal, input, handoff)
  return { effects, dispatch, journal, control, run }
}

describe('supervised CRM inquiry', () => {
  it('only retries a bounded, pre-dispatch verification throttle, preserving the original parameters', async () => {
    const busy = { code: MCP_VERIFICATION_THROTTLED, data: { retryAfterMs: 1 } }
    const callTool = jest.fn().mockRejectedValueOnce(busy).mockResolvedValueOnce({ content: [] })
    const params = { name: 'customers.create_company', _meta: { [MCP_EFFECT_ID_META]: 'referral.101.company' } }
    await expect(callCrmTool({ callTool }, params)).resolves.toEqual({ content: [] })
    expect(callTool.mock.calls).toEqual([[params], [params]])
    callTool.mockReset().mockRejectedValue(busy)
    await expect(callCrmTool({ callTool }, params)).rejects.toBe(busy)
    expect(callTool).toHaveBeenCalledTimes(6)
    callTool.mockReset().mockRejectedValueOnce(busy).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy)
      .mockResolvedValueOnce({ content: [] })
    await expect(callCrmTool({ callTool }, params)).resolves.toEqual({ content: [] })
    const deferred = { ...busy, data: { retryAfterMs: 10_000 } }
    callTool.mockReset().mockRejectedValueOnce(busy).mockRejectedValueOnce(deferred)
    await expect(callCrmTool({ callTool }, params)).rejects.toBe(deferred)
    expect(callTool).toHaveBeenCalledTimes(2)
    const timeout = new Error('Uncertain outcome')
    callTool.mockReset().mockRejectedValue(timeout)
    await expect(callCrmTool({ callTool }, params)).rejects.toBe(timeout)
    expect(callTool).toHaveBeenCalledTimes(1)
  })

  it('identifies a refused tool without forwarding private content or inferring the cause from text', async () => {
    const { journal } = fixture()
    const callTool = jest.fn().mockResolvedValue({
      isError: true, content: [{ type: 'text', text: inquiry.email }],
    })
    const error = await advanceCrmLead({
      getServerCapabilities: () => mcpEffectCapabilities('approval'), callTool,
    }, journal, inquiry).catch((exception: unknown) => exception)
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ code: 'crm_tool_refused', tool: 'customers.match_lead' })
    expect(String(error)).not.toContain(inquiry.email)
    expect(callTool).toHaveBeenCalledTimes(1)
  })

  it('replays a lost response and a repeated lead without duplicating any effect', async () => {
    const { control, run, effects, journal } = fixture()
    control.failOnce = true
    await expect(run()).rejects.toThrow('interrupted')
    expect(await journal.load(inquiry.sourceId)).toMatchObject({ receipts: { company: {} } })
    const ready = await run()
    expect(ready.state).toBe('ready')
    expect(await run()).toEqual(ready)
    expect(effects.size).toBe(4)
    const [company, person, deal, work] = [...effects.values()]
    expect(person.args.companyEntityId).toBe(company.recordId)
    expect(deal.args).toMatchObject({ companyIds: [company.recordId], personIds: [person.recordId] })
    expect(work.args).toMatchObject({ dealId: deal.recordId, personId: person.recordId, ...inquiry.followUp })
    expect(JSON.stringify(await journal.load(inquiry.sourceId))).not.toContain(inquiry.email)
  })

  it('polls the checkpoint after a worker restarts and stops for rejection or a missing execution result', async () => {
    const { control, run, dispatch } = fixture()
    control.status = 'pending'
    const waiting = await run()
    expect(waiting.state).toBe('waiting')
    dispatch.mockClear()
    expect(await run()).toEqual(waiting)
    expect(dispatch.mock.calls.map(([call]) => call.name)).toEqual(['ai_assistant.get_pending_action'])
    for (const status of ['cancelled', 'expired', 'failed']) {
      control.status = status
      expect(await run()).toEqual({
        ...waiting, state: 'review', reason: 'decision_unresolved', step: 'company', decisionStatus: status,
      })
    }
    control.status = 'confirmed'
    control.missingResult = true
    expect(await run()).toEqual(waiting)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000)
    try {
      expect(await run()).toMatchObject({
        state: 'review', reason: 'decision_unresolved', step: 'company', decisionStatus: 'confirmed',
      })
    } finally {
      clock.mockRestore()
    }
  })

  it('refuses to dispatch an old intent without a receipt after server-side retention could have expired', async () => {
    const { control, run, dispatch } = fixture()
    control.failOnce = true
    await expect(run()).rejects.toThrow('interrupted')
    dispatch.mockClear()
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 15 * 60_000)
    expect(await run()).toMatchObject({ state: 'review', reason: 'receipt_missing', step: 'company' })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('stops if a contact appeared while the company was awaiting approval', async () => {
    const { control, run, effects } = fixture()
    control.status = 'pending'
    expect(await run()).toMatchObject({ state: 'waiting', step: 'company' })
    control.status = 'confirmed'
    control.match = true
    expect(await run()).toMatchObject({ state: 'review', reason: 'possible_contact_match' })
    expect(effects.size).toBe(1)
  })

  it.each(['primary', 'personLinked', 'companyLinked'] as const)('rechecks %s on replay and before handoff', async field => {
    const { control, run, effects } = fixture()
    expect((await run()).state).toBe('ready')
    control[field] = false
    const reason = field === 'primary' ? 'contact_affiliation_changed' : 'deal_participants_changed'
    expect(await run()).toEqual({ state: 'review', reason })
    control.outcome = 'won'
    expect(await run(inquiry, { ...inquiry.followUp, title: 'Onboard' })).toEqual({ state: 'review', reason })
    expect(effects.size).toBe(4)
  })

  it('submits canonical time zones and recognizes equivalent spellings on replay', async () => {
    const { run, effects } = fixture()
    const input = { ...inquiry, followUp: { ...inquiry.followUp, timezone: 'europe/warsaw' } }
    const ready = await run(input)
    expect(ready.state).toBe('ready')
    expect(effects.get('referral.101.followUp')?.args.timezone).toBe('Europe/Warsaw')
    expect(await run()).toEqual(ready)
  })

  it('holds a possible duplicate, an unsupported server, changed identity or source and a scheduling conflict', async () => {
    const { control, run, effects, journal } = fixture()
    control.capability = 'direct'
    expect(await run()).toEqual({ state: 'review', reason: 'approval_receipts_unsupported' })
    control.capability = 'approval'
    control.match = true
    expect(await run()).toEqual({ state: 'review', reason: 'possible_customer_match' })
    expect(effects.size).toBe(0)
    control.match = false
    control.conflict = true
    expect(await run()).toEqual({ state: 'review', reason: 'schedule_conflict', step: 'followUp' })
    expect(effects.size).toBe(3)
    control.conflict = false
    expect(await run({ ...inquiry, email: 'different@example.invalid' }))
      .toEqual({ state: 'review', reason: 'source_or_identity_changed' })
    journal.binding = 'other-org'
    expect(await run()).toEqual({ state: 'review', reason: 'source_or_identity_changed' })
    expect(effects.size).toBe(3)
  })

  it('allows correcting a conflict before submission and keeps the submitted time fixed', async () => {
    const { run, control, effects } = fixture()
    control.conflict = true
    expect(await run()).toEqual({ state: 'review', reason: 'schedule_conflict', step: 'followUp' })
    control.conflict = false
    const followUp = { ...inquiry.followUp, scheduledAt: '2027-03-22T13:00:00Z' }
    expect((await run({ ...inquiry, followUp })).state).toBe('ready')
    expect(effects.get('referral.101.followUp')?.args).toMatchObject({ ...followUp, requiredDealState: 'open' })
    expect(await run()).toEqual({ state: 'review', reason: 'appointment_input_changed', step: 'followUp' })
  })

  it.each([
    { change: { scheduledAt: '2026-12-27T09:00:00Z' }, reason: 'appointment_not_future' },
    { change: { interactionType: 'disabled' }, reason: 'interaction_type_unavailable' },
  ])('stops before scheduling and returns $reason', async ({ change, reason }) => {
    const { run, effects } = fixture()
    expect(await run({ ...inquiry, followUp: { ...inquiry.followUp, ...change } })).toEqual({
      state: 'review', reason, step: 'followUp',
    })
    expect(effects.has('referral.101.followUp')).toBe(false)
  })

  it('validates names and time before intake and stops for a loss before qualification', async () => {
    const { run, control, effects } = fixture()
    await expect(run({ ...inquiry, firstName: 'a'.repeat(121) })).rejects.toThrow()
    await expect(run({ ...inquiry, followUp: { ...inquiry.followUp, timezone: 'invalid' } })).rejects.toThrow()
    await expect(run({ ...inquiry, followUp: { ...inquiry.followUp, scheduledAt: '2027-01-01T12:15:01Z' } })).rejects.toThrow()
    expect(effects.size).toBe(0)
    control.outcome = 'lost'
    expect(await run()).toEqual({ state: 'review', reason: 'deal_not_open' })
    expect(effects.size).toBe(3)
  })

  it('checks current work after missed events and stops on drift without creating a replacement', async () => {
    const { run, control, effects } = fixture()
    expect((await run()).state).toBe('ready')
    for (const change of [{ ownerUserId: randomUUID() }, { status: 'canceled' }, { entityId: null },
      { scheduledAt: '2027-05-01T10:00:00Z' }, { dealId: randomUUID() }]) {
      control.interaction = change
      expect(await run()).toEqual({ state: 'review', reason: 'appointment_changed', step: 'followUp' })
    }
    control.interaction = { status: 'done' }
    expect((await run()).state).toBe('ready')
    expect(effects.size).toBe(4)
  })

  it('requires a win and the original instructions to resume an undecided handoff', async () => {
    const { run, control, effects } = fixture()
    const handoff = { ...inquiry.followUp, title: 'Onboard account', ownerUserId: randomUUID() }
    expect(await run(inquiry, handoff)).toEqual({ state: 'review', reason: 'win_required' })
    expect(effects.size).toBe(4)
    control.outcome = 'won'
    control.status = 'pending'
    const waiting = await run(inquiry, handoff)
    const actionId = effects.get('referral.101.handoff')?.actionId
    expect(waiting).toEqual({ state: 'waiting', step: 'handoff', actionId })
    expect(await run()).toEqual({ state: 'review', reason: 'handoff_input_required', actionId })
    expect(await run(inquiry, handoff)).toEqual(waiting)
    expect(effects.size).toBe(5)
  })

  it('only proposes one named handoff for a verified win and never converts an order', async () => {
    const { run, control, effects } = fixture()
    const handoff = { ...inquiry.followUp, title: 'Onboard account', ownerUserId: randomUUID() }
    expect((await run()).state).toBe('ready')
    control.outcome = 'lost'
    expect((await run(inquiry, handoff)).state).toBe('lost')
    expect(effects.size).toBe(4)
    control.outcome = 'won'
    const won = await run(inquiry, handoff)
    expect(won.state).toBe('handed_off')
    expect(await run(inquiry, handoff)).toEqual(won)
    expect(await run()).toEqual(won)
    control.outcome = 'open'
    expect(await run()).toEqual({ state: 'review', reason: 'handoff_changed' })
    control.outcome = 'won'
    expect(effects.size).toBe(5)
    expect(effects.get('referral.101.handoff')).toMatchObject({
      name: 'customers.schedule_interaction', args: { ...handoff, requiredDealState: 'won' },
    })
    expect(await run(inquiry, { ...handoff, ownerUserId: randomUUID() }))
      .toEqual({ state: 'review', reason: 'appointment_input_changed', step: 'handoff' })
  })
})
