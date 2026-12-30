import { parseAgentMarkdown } from '../lib/sdk/agentMarkdown'

describe('parseAgentMarkdown', () => {
  it('parses frontmatter (inline lists) + body instructions', () => {
    const raw = [
      '---',
      'id: deals.health_check',
      'label: Deal health check',
      'description: Assess a deal and propose the next stage.',
      'provider: anthropic',
      'model: claude-sonnet-4-6',
      'tools: [customers.get_deal, customers.analyze]',
      'skills: [deals.stage_playbook]',
      'subAgents: [deals.activity_scan]',
      'maxSteps: 12',
      '---',
      'You assess the health of a sales deal.',
    ].join('\n')

    const parsed = parseAgentMarkdown(raw)
    expect(parsed).not.toBeNull()
    expect(parsed!.id).toBe('deals.health_check')
    expect(parsed!.label).toBe('Deal health check')
    expect(parsed!.description).toBe('Assess a deal and propose the next stage.')
    expect(parsed!.provider).toBe('anthropic')
    expect(parsed!.model).toBe('claude-sonnet-4-6')
    expect(parsed!.tools).toEqual(['customers.get_deal', 'customers.analyze'])
    expect(parsed!.skills).toEqual(['deals.stage_playbook'])
    expect(parsed!.subAgents).toEqual(['deals.activity_scan'])
    expect(parsed!.maxSteps).toBe(12)
    expect(parsed!.instructions).toBe('You assess the health of a sales deal.')
  })

  it('parses block-list form for tools/skills/subAgents', () => {
    const raw = [
      '---',
      'id: a.b',
      'label: A B',
      'description: desc',
      'tools:',
      '  - x.one',
      '  - x.two',
      'skills:',
      '  - s.one',
      '---',
      'body',
    ].join('\n')
    const parsed = parseAgentMarkdown(raw)
    expect(parsed!.tools).toEqual(['x.one', 'x.two'])
    expect(parsed!.skills).toEqual(['s.one'])
    expect(parsed!.subAgents).toEqual([])
  })

  it('ignores a non-numeric maxSteps', () => {
    const raw = ['---', 'id: a.b', 'label: A', 'description: d', 'maxSteps: lots', '---', 'body'].join('\n')
    const parsed = parseAgentMarkdown(raw)
    expect(parsed!.maxSteps).toBeUndefined()
  })

  it('returns null when a required field is missing', () => {
    const noId = ['---', 'label: A', 'description: d', '---', 'body'].join('\n')
    const noLabel = ['---', 'id: a.b', 'description: d', '---', 'body'].join('\n')
    const noDescription = ['---', 'id: a.b', 'label: A', '---', 'body'].join('\n')
    expect(parseAgentMarkdown(noId)).toBeNull()
    expect(parseAgentMarkdown(noLabel)).toBeNull()
    expect(parseAgentMarkdown(noDescription)).toBeNull()
  })

  it('returns null without frontmatter', () => {
    expect(parseAgentMarkdown('no frontmatter here')).toBeNull()
  })

  it('parses block-mapping modelSettings including maxOutputTokens and reasoningEffort', () => {
    const raw = [
      '---',
      'id: deals.reasoner',
      'label: Deal reasoner',
      'description: Deep deal analysis.',
      'modelSettings:',
      '  temperature: 0.2',
      '  topP: 0.9',
      '  topK: 40',
      '  maxOutputTokens: 4096',
      '  seed: 42',
      '  presencePenalty: 0.1',
      '  frequencyPenalty: -0.1',
      '  reasoningEffort: high',
      '  stopSequences:',
      '    - END',
      '    - DONE',
      'tools: [customers.get_deal]',
      '---',
      'Analyze thoroughly.',
    ].join('\n')

    const parsed = parseAgentMarkdown(raw)
    expect(parsed).not.toBeNull()
    expect(parsed!.modelSettings).toEqual({
      temperature: 0.2,
      topP: 0.9,
      topK: 40,
      maxOutputTokens: 4096,
      seed: 42,
      presencePenalty: 0.1,
      frequencyPenalty: -0.1,
      reasoningEffort: 'high',
      stopSequences: ['END', 'DONE'],
    })
    expect(parsed!.tools).toEqual(['customers.get_deal'])
  })

  it('parses inline object modelSettings (JSON and YAML flow syntax)', () => {
    const jsonInline = [
      '---',
      'id: a.json',
      'label: A',
      'description: d',
      'modelSettings: {"temperature": 0.3, "maxOutputTokens": 2048, "reasoningEffort": "medium", "stopSequences": ["STOP"]}',
      '---',
      'body',
    ].join('\n')
    expect(parseAgentMarkdown(jsonInline)!.modelSettings).toEqual({
      temperature: 0.3,
      maxOutputTokens: 2048,
      reasoningEffort: 'medium',
      stopSequences: ['STOP'],
    })

    const flowInline = [
      '---',
      'id: a.flow',
      'label: A',
      'description: d',
      'modelSettings: { temperature: 0, seed: 7, reasoningEffort: none, stopSequences: [\'END, NOW\', \'DONE\'] }',
      '---',
      'body',
    ].join('\n')
    expect(parseAgentMarkdown(flowInline)!.modelSettings).toEqual({
      temperature: 0,
      seed: 7,
      reasoningEffort: 'none',
      stopSequences: ['END, NOW', 'DONE'],
    })
  })

  it('preserves quoted # characters inside stopSequences while stripping trailing YAML comments', () => {
    const inlineDoubleQuoted = [
      '---',
      'id: a.hash_inline',
      'label: Hash inline',
      'description: Stop sequences with #.',
      'modelSettings:',
      '  stopSequences: ["Ticket #123", "Ref #456"] # stop at ticket markers',
      '  reasoningEffort: low # keep latency low',
      '---',
      'body',
    ].join('\n')
    expect(parseAgentMarkdown(inlineDoubleQuoted)!.modelSettings).toEqual({
      stopSequences: ['Ticket #123', 'Ref #456'],
      reasoningEffort: 'low',
    })

    const inlineSingleQuoted = [
      '---',
      'id: a.hash_single',
      'label: Hash single',
      'description: Single-quoted stop sequences with #.',
      'modelSettings:',
      '  stopSequences: [\'Ticket #123\', \'DONE\'] # trailing comment',
      '---',
      'body',
    ].join('\n')
    expect(parseAgentMarkdown(inlineSingleQuoted)!.modelSettings).toEqual({
      stopSequences: ['Ticket #123', 'DONE'],
    })

    const blockListWithHash = [
      '---',
      'id: a.hash_block',
      'label: Hash block',
      'description: Block stop sequences with #.',
      'modelSettings:',
      '  stopSequences:',
      '    - "Ticket #123" # trailing comment',
      '    - \'Ref #456\' # another comment',
      '---',
      'body',
    ].join('\n')
    expect(parseAgentMarkdown(blockListWithHash)!.modelSettings).toEqual({
      stopSequences: ['Ticket #123', 'Ref #456'],
    })

    const inlineObjectWithHash = [
      '---',
      'id: a.hash_obj',
      'label: Hash obj',
      'description: Inline object with quoted #.',
      'modelSettings: { temperature: 0.2, stopSequences: ["Ticket #123"] } # inline comment',
      '---',
      'body',
    ].join('\n')
    expect(parseAgentMarkdown(inlineObjectWithHash)!.modelSettings).toEqual({
      temperature: 0.2,
      stopSequences: ['Ticket #123'],
    })
  })

  it('omits modelSettings when empty', () => {
    const raw = ['---', 'id: a.empty', 'label: A', 'description: d', 'modelSettings: {}', '---', 'body'].join('\n')
    expect(parseAgentMarkdown(raw)!.modelSettings).toBeUndefined()
  })

  it.each([
    [
      'empty stopSequence item in inline array',
      ['---', 'id: a.bad0', 'label: A', 'description: d', 'modelSettings:', '  stopSequences: ["END", ""]', '---', 'body'].join('\n'),
    ],
    [
      'raw providerOptions in block form',
      ['---', 'id: a.bad', 'label: A', 'description: d', 'modelSettings:', '  providerOptions:', '    openai: {}', '---', 'body'].join('\n'),
    ],
    [
      'raw providerOptions inline',
      ['---', 'id: a.bad2', 'label: A', 'description: d', 'modelSettings: {"providerOptions": {"openai": {"user": "x"}}}', '---', 'body'].join('\n'),
    ],
    [
      'invalid reasoningEffort value',
      ['---', 'id: a.bad3', 'label: A', 'description: d', 'modelSettings:', '  reasoningEffort: extreme', '---', 'body'].join('\n'),
    ],
    [
      'out-of-range maxOutputTokens',
      ['---', 'id: a.bad4', 'label: A', 'description: d', 'modelSettings:', '  maxOutputTokens: 999999', '---', 'body'].join('\n'),
    ],
    [
      'out-of-range temperature',
      ['---', 'id: a.bad5', 'label: A', 'description: d', 'modelSettings:', '  temperature: 3.5', '---', 'body'].join('\n'),
    ],
  ])('rejects invalid modelSettings (%s)', (_label, raw) => {
    expect(() => parseAgentMarkdown(raw)).toThrow(/invalid modelSettings/i)
  })
})
