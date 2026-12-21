import {
  KNOWN_STEP_SUB_STATUSES,
  STEP_SUB_STATUS_CUSTOM_KEY,
  describeStepSubStatus,
  formatStepSubStatus,
  humanizeStepSubStatus,
} from '../step-sub-status'
import { describeRunLogLine, RUN_LOG_MESSAGE_MAX_LENGTH } from '../run-log'
import en from '../../i18n/en.json'
import de from '../../i18n/de.json'
import es from '../../i18n/es.json'
import pl from '../../i18n/pl.json'
import ko from '../../i18n/ko.json'

const translate = (key: string, fallback?: string, params?: Record<string, string | number>) => {
  const template = (en as Record<string, string>)[key] ?? fallback ?? key
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? `{${name}}`))
}

describe('step sub-status presentation', () => {
  it('translates a known key', () => {
    expect(describeStepSubStatus('on_call')).toEqual({ key: 'workflows.stepSubStatus.on_call', fallback: 'On call' })
    expect(formatStepSubStatus('ringing', translate)).toBe('Ringing')
  })

  it('routes an unknown key through the one declared custom message, humanized', () => {
    expect(describeStepSubStatus('voice.agent-thinking')).toEqual({
      key: STEP_SUB_STATUS_CUSTOM_KEY,
      fallback: '{label}',
      params: { label: 'Voice agent thinking' },
    })
    expect(formatStepSubStatus('awaiting_callback', translate)).toBe('Awaiting callback')
  })

  it('renders nothing for an absent sub-status', () => {
    expect(formatStepSubStatus(null, translate)).toBeNull()
    expect(formatStepSubStatus('   ', translate)).toBeNull()
    expect(humanizeStepSubStatus('ON_CALL')).toBe('On call')
  })

  it('declares every known key and the custom message in every locale', () => {
    for (const locale of [en, de, es, pl, ko] as Array<Record<string, string>>) {
      for (const key of KNOWN_STEP_SUB_STATUSES) {
        expect(locale[`workflows.stepSubStatus.${key}`]).toEqual(expect.any(String))
      }
      expect(locale[STEP_SUB_STATUS_CUSTOM_KEY]).toContain('{label}')
      expect(locale['workflows.events.types.STEP_PROGRESS']).toEqual(expect.any(String))
    }
  })
})

describe('run log lines', () => {
  it('reads an optional message from any event payload', () => {
    expect(describeRunLogLine({ stepId: 'call', subStatus: 'on_call', message: 'Customer picked up' })).toEqual({
      message: 'Customer picked up',
      stepId: 'call',
      subStatus: 'on_call',
    })
  })

  it('leaves events without a message or sub-status alone', () => {
    expect(describeRunLogLine({ fromStepId: 'a', toStepId: 'b' })).toBeNull()
    expect(describeRunLogLine(null)).toBeNull()
    expect(describeRunLogLine(['message'])).toBeNull()
    expect(describeRunLogLine({ message: '   ' })).toBeNull()
  })

  it('caps an oversized message', () => {
    const line = describeRunLogLine({ message: 'x'.repeat(RUN_LOG_MESSAGE_MAX_LENGTH + 50) })
    expect(line?.message).toHaveLength(RUN_LOG_MESSAGE_MAX_LENGTH + 1)
  })
})
