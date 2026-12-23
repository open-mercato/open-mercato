import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createWorkflowDefinitionInputSchema } from '@open-mercato/core/modules/workflows/data/validators'
import { evaluateWorkflowDefinition } from '@open-mercato/core/modules/workflows/lib/definition-evaluation'
import { mapAgentResultToContext } from '@open-mercato/core/modules/workflows/lib/agent-result-mapping'
import { shapeResult } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/runtime/persistence'
import { voiceConversationResultSchema } from '../data/validators'
import { voiceConversationInputSchema } from '../lib/runtime-runner'
import {
  buildCallPhaseProgress,
  callPhaseForStatus,
  ELEVENLABS_CALL_PHASES,
  isElevenLabsCallPhase,
} from '../lib/conversation-settings'
import {
  callPhaseFromProgress,
  callStatusFallbackLabel,
  callStatusFromConversationStatus,
  callStatusLabelKey,
  callStatusTone,
} from '../components/callStatus'
import { conversationListQuerySchema } from '../lib/conversations/read'
import injectionTable from '../widgets/injection-table'
import workflowCallStatusWidget from '../widgets/injection/workflow-call-status/widget'
import { bookOfferedSlotStubTool } from '../../../../examples/booking-tool.stub'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => {
    throw new Error('[internal] not used')
  }),
}))

const RUN_ID = '44444444-4444-4444-8444-444444444444'

function researchDataOf(result: ReturnType<typeof shapeResult>): unknown {
  if (result.kind !== 'research') throw new Error('[internal] expected a research result')
  return result.data
}
const CONVERSATION_ID = '55555555-5555-4555-8555-555555555555'

type ExampleDefinition = {
  workflowId: string
  definition: {
    steps: Array<{ stepId: string; stepType: string; activities?: Array<{ activityType: string; config: Record<string, unknown> }> }>
    transitions: Array<Record<string, unknown>>
  }
}

function readExample(): ExampleDefinition {
  return JSON.parse(readFileSync(join(__dirname, '..', '..', '..', '..', 'examples', 'waitlist-recovery.workflow.json'), 'utf8')) as ExampleDefinition
}

describe('call phases on run.progress', () => {
  it('maps active conversation statuses to live phases and terminal ones to none', () => {
    expect(ELEVENLABS_CALL_PHASES).toEqual(['ringing', 'on_call', 'ending'])
    expect(callPhaseForStatus('requested')).toBe('ringing')
    expect(callPhaseForStatus('in_progress')).toBe('on_call')
    expect(callPhaseForStatus('ending')).toBe('ending')
    for (const status of ['completed', 'declined', 'missed', 'failed', 'expired', 'unknown']) {
      expect(callPhaseForStatus(status)).toBeNull()
    }
  })

  it('builds an id-only progress payload carrying phase and status', () => {
    expect(buildCallPhaseProgress('on_call', CONVERSATION_ID)).toEqual({
      phase: 'on_call',
      status: 'on_call',
      externalRunner: 'elevenlabs',
      conversationId: CONVERSATION_ID,
    })
  })

  it('reads call phases of its own run only and ignores tool-call progress', () => {
    expect(callPhaseFromProgress({ runId: RUN_ID, phase: 'ringing' }, RUN_ID)).toBe('ringing')
    expect(callPhaseFromProgress({ runId: 'other', phase: 'on_call' }, RUN_ID)).toBeNull()
    expect(callPhaseFromProgress({ runId: RUN_ID, phase: 'started', tool: 'x' }, RUN_ID)).toBeNull()
    expect(callPhaseFromProgress(null, RUN_ID)).toBeNull()
    expect(isElevenLabsCallPhase('finished')).toBe(false)
  })

  it('presents a live phase or the final status with DS tones and i18n keys', () => {
    const ringing = callStatusFromConversationStatus('requested')
    expect(ringing).toEqual({ kind: 'phase', phase: 'ringing' })
    expect(callStatusLabelKey(ringing)).toBe('elevenlabs.workflowCallStatus.phase.ringing')
    expect(callStatusFallbackLabel(ringing)).toBe('Ringing')
    expect(callStatusTone(ringing)).toBe('info')
    const ending = callStatusFromConversationStatus('ending')
    expect(callStatusTone(ending)).toBe('warning')
    const completed = callStatusFromConversationStatus('completed')
    expect(completed).toEqual({ kind: 'final', status: 'completed' })
    expect(callStatusLabelKey(completed)).toBe('elevenlabs.conversations.status.completed')
    expect(callStatusTone(completed)).toBe('success')
  })

  it('ships every call-status label in all locales', () => {
    const keys = [
      'elevenlabs.workflowCallStatus.label',
      'elevenlabs.workflowCallStatus.open',
      ...ELEVENLABS_CALL_PHASES.map((phase) => `elevenlabs.workflowCallStatus.phase.${phase}`),
    ]
    for (const locale of ['en', 'pl', 'de', 'es', 'ko']) {
      const messages = JSON.parse(readFileSync(join(__dirname, '..', 'i18n', `${locale}.json`), 'utf8')) as Record<string, string>
      for (const key of keys) expect(typeof messages[key]).toBe('string')
    }
  })
})

describe('workflow call-status widget', () => {
  it('is injected into the workflows deferred-agent spot and gated on conversation view', () => {
    expect(injectionTable['workflows.instance.step:deferred-agent']).toEqual([
      { widgetId: 'elevenlabs.injection.workflow-call-status', priority: 50 },
    ])
    expect(workflowCallStatusWidget.metadata.id).toBe('elevenlabs.injection.workflow-call-status')
    expect(workflowCallStatusWidget.metadata.features).toEqual(['elevenlabs.conversations.view'])
  })

  it('lists conversations by AO run id', () => {
    expect(conversationListQuerySchema.parse({ agentRunId: RUN_ID })).toMatchObject({ agentRunId: RUN_ID })
    expect(conversationListQuerySchema.safeParse({ agentRunId: 'not-a-uuid' }).success).toBe(false)
  })
})

describe('INVOKE_AGENT outcome mapping', () => {
  it('maps the voice result onto the documented outputMapping paths', () => {
    const output = voiceConversationResultSchema.parse({ outcome: 'booked', summary: 'Booked 10:00', collected: { slot: '10:00' } })
    const mapped = mapAgentResultToContext(
      { kind: 'research', agentId: 'elevenlabs.voice_conversation', data: researchDataOf(shapeResult('research', output)) },
      { callOutcome: 'data.outcome', callSummary: 'data.summary', callData: 'data.collected', disposition: 'disposition' },
    )
    expect(mapped).toEqual({
      callOutcome: 'booked',
      callSummary: 'Booked 10:00',
      callData: { slot: '10:00' },
      disposition: 'researcher',
    })
  })
})

describe('waitlist recovery example', () => {
  const example = readExample()

  it('is a valid workflow definition with no blocking problems', () => {
    const parsed = createWorkflowDefinitionInputSchema.safeParse(example)
    if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues))
    const evaluation = evaluateWorkflowDefinition(parsed.data.definition)
    expect(evaluation.problems.filter((problem) => problem.severity === 'error')).toEqual([])
  })

  it('starts the voice agent with input the runner accepts once interpolated', () => {
    const call = example.definition.steps.find((step) => step.stepId === 'call_waitlisted')
    expect(call?.stepType).toBe('AUTOMATED')
    const activity = call?.activities?.[0]
    expect(activity?.activityType).toBe('INVOKE_AGENT')
    expect(activity?.config.agentId).toBe('elevenlabs.voice_conversation')
    const interpolated = JSON.parse(
      JSON.stringify(activity?.config.input)
        .replace('{{context.customerId}}', '77777777-7777-4777-8777-777777777777')
        .replace('{{context.offeredSlotId}}', 'slot-1')
        .replace('{{context.offeredSlotLabel}}', 'Tuesday 10:00'),
    )
    expect(voiceConversationInputSchema.safeParse(interpolated).success).toBe(true)
    expect(activity?.config.outputMapping).toEqual({
      callOutcome: 'data.outcome',
      callSummary: 'data.summary',
      callData: 'data.collected',
    })
  })

  it('routes the researcher outcome to the branch step and failures to a person', () => {
    const outcomeRoutes = example.definition.transitions.filter((transition) => transition.kind === 'outcome')
    expect(outcomeRoutes.map((route) => [route.outcomeKind, route.toStepId])).toEqual([
      ['researcher', 'route_outcome'],
      ['error', 'follow_up'],
    ])
    const branches = example.definition.transitions
      .filter((transition) => transition.fromStepId === 'route_outcome')
      .map((transition) => transition.toStepId)
    expect(branches).toEqual(['slot_filled', 'offer_next', 'offer_next', 'follow_up'])
  })
})

describe('booking tool stub', () => {
  it('is an external, subject-pinned write tool that books nothing', async () => {
    expect(bookOfferedSlotStubTool.external).toMatchObject({ expose: true, allowMutation: true, subjectArg: 'customerId' })
    expect(bookOfferedSlotStubTool.isMutation).toBe(true)
    const result = await bookOfferedSlotStubTool.handler(
      { customerId: '77777777-7777-4777-8777-777777777777', slotId: 'slot-1' },
      {} as never,
    )
    expect(result).toMatchObject({ booked: false, stub: true })
  })
})
