/** @jest-environment node */
import { z } from 'zod'
import {
  CUSTOM_AGENT_ID_PREFIX,
  assertNotReservedCustomAgentId,
  isReservedCustomAgentId,
} from '../lib/sdk/agentDefinitionSource'
import { parseAgentMarkdown } from '../lib/sdk/agentMarkdown'
import { defineAgent, getAgentEntry, registerFileAgent, type AgentRegistryEntry } from '../lib/sdk/defineAgent'

const dummySchema = z.object({
  kind: z.literal('research'),
  data: z.object({ ok: z.boolean() }),
})

function markdownWithId(id: string): string {
  return [
    '---',
    `id: ${id}`,
    'label: Test Agent',
    'description: Test description',
    '---',
    'Instructions body.',
  ].join('\n')
}

function fileEntryWithId(id: string): AgentRegistryEntry {
  return {
    id,
    moduleId: 'agent_examples',
    resultKind: 'research',
    schema: dummySchema,
    tools: [],
    skills: [],
    subAgents: [],
    label: 'Test File Agent',
    description: 'Test file agent description',
    instructions: 'Instructions body.',
    runtime: 'native',
    definitionSource: 'file',
  }
}

describe('reserved custom. agent ID prefix guard', () => {
  it('detects custom. prefix with isReservedCustomAgentId and throws via assertNotReservedCustomAgentId', () => {
    expect(CUSTOM_AGENT_ID_PREFIX).toBe('custom.')
    expect(isReservedCustomAgentId('custom.pricing')).toBe(true)
    expect(isReservedCustomAgentId('custom.')).toBe(true)
    expect(isReservedCustomAgentId('  custom.pricing  ')).toBe(true)
    expect(isReservedCustomAgentId('custom_module.pricing')).toBe(false)
    expect(isReservedCustomAgentId('deals.custom.pricing')).toBe(false)

    expect(() => assertNotReservedCustomAgentId('custom.pricing')).toThrow(/reserved "custom\." prefix/)
    expect(() => assertNotReservedCustomAgentId('deals.custom_pricing')).not.toThrow()
  })

  it('rejects custom.* IDs in defineAgent without registering them', () => {
    for (const id of ['custom.pricing', 'custom.', '  custom.padded']) {
      expect(() =>
        defineAgent({
          id,
          moduleId: 'agent_examples',
          label: 'Custom Static',
          description: 'Should fail',
          instructions: 'Never registered.',
          result: { kind: 'research', schema: dummySchema },
        }),
      ).toThrow(/reserved "custom\." prefix/)
      expect(getAgentEntry(id)).toBeUndefined()
    }
  })

  it('rejects custom.* IDs in registerFileAgent without registering them', () => {
    for (const id of ['custom.file_agent', 'custom.', '  custom.file_padded']) {
      expect(() => registerFileAgent(fileEntryWithId(id))).toThrow(/reserved "custom\." prefix/)
      expect(getAgentEntry(id)).toBeUndefined()
    }
  })

  it('rejects custom.* IDs in parseAgentMarkdown', () => {
    expect(() => parseAgentMarkdown(markdownWithId('custom.markdown_agent'))).toThrow(/reserved "custom\." prefix/)
    expect(() => parseAgentMarkdown(markdownWithId('"custom.quoted_agent"'))).toThrow(/reserved "custom\." prefix/)
    expect(() => parseAgentMarkdown(markdownWithId('custom.'))).toThrow(/reserved "custom\." prefix/)
  })

  it('still allows non-reserved IDs containing custom outside the prefix', () => {
    const parsed = parseAgentMarkdown(markdownWithId('custom_module.research_agent'))
    expect(parsed?.id).toBe('custom_module.research_agent')

    const nested = parseAgentMarkdown(markdownWithId('deals.custom_agent'))
    expect(nested?.id).toBe('deals.custom_agent')

    expect(() =>
      defineAgent({
        id: 'custom_prefix_test.allowed_code_agent',
        moduleId: 'agent_examples',
        label: 'Allowed Code Agent',
        description: 'Does not start with custom.',
        instructions: 'Allowed.',
        result: { kind: 'research', schema: dummySchema },
      }),
    ).not.toThrow()
    expect(getAgentEntry('custom_prefix_test.allowed_code_agent')).toBeDefined()

    expect(() => registerFileAgent(fileEntryWithId('custom_prefix_test.allowed_file_agent'))).not.toThrow()
    expect(getAgentEntry('custom_prefix_test.allowed_file_agent')).toBeDefined()
  })
})
