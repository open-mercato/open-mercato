/** @jest-environment node */
import { z } from 'zod'
import { defineAgent, getAgentEntry } from '../lib/sdk/defineAgent'
import type { AgentRuntime } from '../lib/sdk/defineAgent'

const schema = z.object({ kind: z.literal('research'), data: z.unknown() })

function declare(id: string, runtime?: AgentRuntime, externalRunner?: string) {
  return defineAgent({
    id,
    moduleId: 'agent_orchestrator',
    label: id,
    description: id,
    instructions: 'BASE',
    ...(runtime ? { runtime } : {}),
    ...(externalRunner !== undefined ? { externalRunner } : {}),
    result: { kind: 'research', schema },
  })
}

describe('defineAgent runtime selection', () => {
  it('registers runtime external with its runner key', () => {
    declare('test.external_voice', 'external', 'elevenlabs')
    expect(getAgentEntry('test.external_voice')).toMatchObject({ runtime: 'external', externalRunner: 'elevenlabs' })
  })

  it('keeps native as the default and accepts the legacy in-process alias', () => {
    declare('test.default_native')
    declare('test.legacy_native', 'in-process' as unknown as AgentRuntime)
    expect(getAgentEntry('test.default_native')?.runtime).toBe('native')
    expect(getAgentEntry('test.legacy_native')?.runtime).toBe('native')
    expect(getAgentEntry('test.default_native')?.externalRunner).toBeUndefined()
  })

  it('rejects an external agent without a valid runner key', () => {
    expect(() => declare('test.external_missing', 'external')).toThrow('without a valid externalRunner')
    expect(() => declare('test.external_bad', 'external', 'Not Valid')).toThrow('without a valid externalRunner')
  })

  it('rejects externalRunner without runtime external, and rejects unsupported runtime values', () => {
    expect(() => declare('test.runner_only', undefined, 'elevenlabs')).toThrow("without runtime 'external'")
    expect(() => declare('test.unsupported_runtime', 'legacy-sidecar' as unknown as AgentRuntime)).toThrow(
      'declares unsupported runtime',
    )
  })
})
