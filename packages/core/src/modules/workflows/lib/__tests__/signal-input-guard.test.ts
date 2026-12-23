import {
  ENGINE_INTERNAL_SIGNAL_NAMES,
  findExternalSignalViolation,
  findReservedSignalPayloadKeys,
  isExternalSignalRefusalCode,
} from '../signal-input-guard'
import { INVOKE_AGENT_SIGNAL_NAME, SUB_WORKFLOW_SIGNAL_NAME } from '../activity-executor'
import { RESERVED_WORKFLOW_CONTEXT_KEYS, findReservedContextKeys } from '../workflow-executor'
import { WORKFLOW_AGENT_OUTCOME_CONTEXT_KEY, WORKFLOW_GUARDRAIL_BLOCK_CONTEXT_KEY } from '../outcome-routing'

describe('external signal input guard (#10609)', () => {
  it('lists the engine-internal resume signals', () => {
    expect([...ENGINE_INTERNAL_SIGNAL_NAMES].sort()).toEqual(
      [INVOKE_AGENT_SIGNAL_NAME, SUB_WORKFLOW_SIGNAL_NAME].sort(),
    )
  })

  it('refuses every engine-reserved context key in a payload', () => {
    for (const key of RESERVED_WORKFLOW_CONTEXT_KEYS) {
      expect(findReservedSignalPayloadKeys({ [key]: 1 })).toEqual([key])
    }
  })

  it('reserves the agent outcome and guardrail markers for context writes too', () => {
    expect(
      findReservedContextKeys({
        [WORKFLOW_AGENT_OUTCOME_CONTEXT_KEY]: {},
        [WORKFLOW_GUARDRAIL_BLOCK_CONTEXT_KEY]: {},
      }),
    ).toEqual([WORKFLOW_AGENT_OUTCOME_CONTEXT_KEY, WORKFLOW_GUARDRAIL_BLOCK_CONTEXT_KEY])
  })

  it('refuses any __-prefixed key, not only the listed ones', () => {
    expect(findReservedSignalPayloadKeys({ __anything: 1, ok: 2, _single: 3 })).toEqual(['__anything'])
  })

  it('accepts ordinary payloads, including author-visible disposition', () => {
    expect(
      findExternalSignalViolation({ signalName: 'payment_confirmed', payload: { disposition: 'approved', amount: 1 } }),
    ).toBeNull()
    expect(findExternalSignalViolation({ signalName: 'payment_confirmed' })).toBeNull()
  })

  it('reports the internal name before reserved keys', () => {
    expect(
      findExternalSignalViolation({ signalName: INVOKE_AGENT_SIGNAL_NAME, payload: { __agentOutcome: {} } }),
    ).toEqual({ code: 'RESERVED_SIGNAL_NAME', signalName: INVOKE_AGENT_SIGNAL_NAME })
    expect(
      findExternalSignalViolation({ signalName: 'custom', payload: { __agentOutcome: {}, keep: 1 } }),
    ).toEqual({ code: 'RESERVED_SIGNAL_PAYLOAD_KEY', reservedKeys: ['__agentOutcome'] })
  })

  it('classifies refusal codes', () => {
    expect(isExternalSignalRefusalCode('RESERVED_SIGNAL_NAME')).toBe(true)
    expect(isExternalSignalRefusalCode('RESERVED_SIGNAL_PAYLOAD_KEY')).toBe(true)
    expect(isExternalSignalRefusalCode('RESERVED_SIGNAL_TARGET')).toBe(true)
    expect(isExternalSignalRefusalCode('WORKFLOW_NOT_PAUSED')).toBe(false)
  })
})
