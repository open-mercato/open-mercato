jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner', () => ({
  createAiApiOperationRunner: jest.fn(() => {
    throw new Error('runner factory must be stubbed in tests')
  }),
}))

jest.mock('../commands/shared', () => ({ assertDefinitionSavable: jest.fn() }))
jest.mock('../lib/access', () => ({ resolveAccessForUser: jest.fn() }))

import aiAgents, { promptTemplate, REPORT_BUILDER_ALLOWED_TOOLS } from '../ai-agents'
import { aiTools } from '../ai-tools'
import { features } from '../acl'
import { hasFeature } from '@open-mercato/shared/security/features'

const GENERAL_PURPOSE_TOOLS = new Set(['meta.describe_agent'])

describe('reports.report_builder agent', () => {
  const agent = aiAgents.find((entry) => entry.id === 'reports.report_builder')!

  it('is the only agent of the reports module', () => {
    expect(aiAgents.map((entry) => entry.id)).toEqual(['reports.report_builder'])
    expect(agent.moduleId).toBe('reports')
    expect(agent.executionMode).toBe('chat')
  })

  it('is write-capable behind the confirm-required approval gate', () => {
    expect(agent.readOnly).toBe(false)
    expect(agent.mutationPolicy).toBe('confirm-required')
  })

  it('allows only tools that exist, including every report-builder mutation tool', () => {
    const toolNames = new Set(aiTools.map((entry) => entry.name))
    for (const name of agent.allowedTools) {
      if (GENERAL_PURPOSE_TOOLS.has(name)) continue
      expect(toolNames.has(name)).toBe(true)
    }
    expect(agent.allowedTools).toEqual([...REPORT_BUILDER_ALLOWED_TOOLS])
    expect(agent.allowedTools).toEqual(expect.arrayContaining([
      'reports.list_datasets',
      'reports.list_reports',
      'reports.preview_report',
      'reports.create_report',
      'reports.update_report',
      'reports.create_dashboard',
      'reports.add_dashboard_tile',
      'reports.describe_dataset',
      'reports.run_report',
      'reports.list_dashboards',
    ]))
    const allowedMutations = aiTools.filter((entry) => entry.isMutation && agent.allowedTools.includes(entry.name)).map((entry) => entry.name)
    expect(allowedMutations).toEqual(['reports.create_report', 'reports.update_report', 'reports.create_dashboard', 'reports.add_dashboard_tile'])
  })

  it('requires declared features that cover every allowed reports tool', () => {
    const declared = new Set(features.map((feature) => feature.id))
    for (const feature of agent.requiredFeatures ?? []) expect(declared.has(feature)).toBe(true)
    for (const name of agent.allowedTools) {
      const definition = aiTools.find((entry) => entry.name === name)
      if (!definition) continue
      for (const feature of definition.requiredFeatures ?? []) {
        expect(declared.has(feature)).toBe(true)
        if (feature === 'reports.view' || feature === 'reports.author') expect(hasFeature(agent.requiredFeatures, feature)).toBe(true)
      }
    }
  })

  it('compiles a structured prompt with the six sections in order', () => {
    expect(promptTemplate.sections.map((section) => section.name)).toEqual(['role', 'scope', 'data', 'tools', 'mutationPolicy', 'responseStyle'])
    const order = ['ROLE', 'SCOPE', 'DATA', 'TOOLS', 'MUTATION POLICY', 'RESPONSE STYLE'].map((heading) => agent.systemPrompt.indexOf(`${heading}\n`))
    expect(order.every((index) => index >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it('documents the build flow and the definition features that have landed', () => {
    const prompt = agent.systemPrompt
    for (const token of [
      'reports.list_datasets',
      'reports.describe_dataset',
      'reports.preview_report',
      'reports.create_report',
      'flat_list',
      'subtotalsOnly',
      '"week"',
      'pivot',
      'funnel',
      'seriesField',
      'summary',
      'relative_date',
      'buckets',
      'summaryFormulas',
      '"defined"',
      'optimistic_lock_conflict',
    ]) {
      expect(prompt).toContain(token)
    }
    expect(prompt.indexOf('reports.list_datasets')).toBeLessThan(prompt.indexOf('reports.preview_report'))
  })
})
