import fs from 'node:fs'
import path from 'node:path'
import { readMigrationsSql } from './helpers/migrations'
import { describe, test, expect } from '@jest/globals'
import { agentProposalSchema, proposalOptionSchema } from '../data/validators'
import {
  deriveEnvelopeConfidence,
  findProposalOption,
  hasProposalOptions,
  leadProposalOption,
  listProposalOptionIds,
  normalizeProposalEnvelope,
  rankProposalOptions,
  readProposalActions,
  replaceOptionActions,
  selectProposalPayloadOption,
} from '../data/proposalEnvelope'
import { shapeResult } from '../lib/runtime/persistence'
import { AgentOutputInvalidError } from '../lib/runtime/errors'

/**
 * The proposal envelope (spec `2026-08-11-agent-taxonomy.md`, Phase 1).
 *
 * `{ options[], rationale? }` is the only proposal shape: the pre-envelope
 * `{ actions, confidence, rationale }` payload is no longer lifted.
 */

const ACTION = { type: 'set_stage', payload: { stage: 'won' } }

describe('the option schema states the bounds', () => {
  test('an option must carry at least one action', () => {
    expect(proposalOptionSchema.safeParse({ id: 'a', label: 'A', actions: [] }).success).toBe(false)
    expect(proposalOptionSchema.safeParse({ id: 'a', label: 'A', actions: [ACTION] }).success).toBe(true)
  })

  test('an envelope may legally carry no options at all', () => {
    expect(agentProposalSchema.safeParse({ options: [] }).success).toBe(true)
  })

  test('the pre-envelope shape does NOT validate — this is a wire change, not a generalization', () => {
    expect(agentProposalSchema.safeParse({ actions: [ACTION], confidence: 0.9 }).success).toBe(false)
  })

  test('bounds: at most ten options, a 120-char label, a 2000-char rationale', () => {
    const option = { id: 'a', label: 'A', actions: [ACTION] }
    expect(agentProposalSchema.safeParse({ options: Array(11).fill(option) }).success).toBe(false)
    expect(proposalOptionSchema.safeParse({ ...option, label: 'x'.repeat(121) }).success).toBe(false)
    expect(proposalOptionSchema.safeParse({ ...option, rationale: 'x'.repeat(2001) }).success).toBe(false)
  })
})

describe('normalizeProposalEnvelope', () => {
  test('a pre-envelope payload is no longer lifted into an option', () => {
    const legacy = { actions: [ACTION], confidence: 0.85, rationale: 'because' }
    expect(normalizeProposalEnvelope(legacy, 'deals.health_check')).toEqual({ options: [], rationale: 'because' })
    expect(hasProposalOptions(legacy)).toBe(false)
  })

  test('an option without its own id or label gets the agent label and an indexed id', () => {
    const envelope = normalizeProposalEnvelope(
      { options: [{ actions: [ACTION], confidence: 0.85 }], rationale: 'because' },
      'deals.health_check',
    )
    expect(envelope).toEqual({
      options: [{ id: 'primary_1', label: 'deals.health_check', actions: [ACTION], confidence: 0.85 }],
      rationale: 'because',
    })
    expect(agentProposalSchema.safeParse(envelope).success).toBe(true)
  })

  test('hasProposalOptions accepts an encrypted-JSONB string and an empty option set', () => {
    expect(hasProposalOptions(JSON.stringify({ options: [] }))).toBe(true)
    expect(hasProposalOptions({ options: [] })).toBe(true)
    expect(hasProposalOptions(null)).toBe(false)
  })

  test('an already-canonical envelope passes through untouched', () => {
    const envelope = { options: [{ id: 'a', label: 'A', actions: [ACTION], confidence: 0.3 }], rationale: 'r' }
    expect(normalizeProposalEnvelope(envelope)).toEqual(envelope)
  })

  test('an option carrying no runnable action is dropped rather than persisted invalid', () => {
    const envelope = normalizeProposalEnvelope({
      options: [
        { id: 'a', label: 'A', actions: [] },
        { id: 'b', label: 'B', actions: [ACTION] },
      ],
    })
    expect(listProposalOptionIds(envelope)).toEqual(['b'])
  })

  test('duplicate option ids are disambiguated — selectedOptionId must never be ambiguous', () => {
    const envelope = normalizeProposalEnvelope({
      options: [
        { id: 'a', label: 'A', actions: [ACTION] },
        { id: 'a', label: 'A2', actions: [ACTION] },
      ],
    })
    expect(listProposalOptionIds(envelope)).toEqual(['a', 'a_2'])
  })

  test('duplicate option ids at the 100-char limit stay distinct and within the max length', () => {
    const maxId = 'x'.repeat(100)
    const envelope = normalizeProposalEnvelope({
      options: [
        { id: maxId, label: 'First', actions: [{ type: 'set_stage', payload: { stage: 'first' } }] },
        { id: maxId, label: 'Second', actions: [{ type: 'set_stage', payload: { stage: 'second' } }] },
        { id: maxId, label: 'Third', actions: [{ type: 'set_stage', payload: { stage: 'third' } }] },
      ],
    })
    const ids = listProposalOptionIds(envelope)
    expect(new Set(ids).size).toBe(3)
    for (const id of ids) {
      expect(id.length).toBeLessThanOrEqual(100)
    }
    expect(ids).toEqual([maxId, `${'x'.repeat(98)}_2`, `${'x'.repeat(98)}_3`])
    expect(findProposalOption(envelope, ids[1])?.actions[0].payload).toEqual({ stage: 'second' })
    expect(findProposalOption(envelope, ids[2])?.actions[0].payload).toEqual({ stage: 'third' })
  })

  test('duplicate 100-char ids avoid colliding with an existing suffixed id', () => {
    const maxId = 'y'.repeat(100)
    const existingSuffixed = `${'y'.repeat(98)}_2`
    const envelope = normalizeProposalEnvelope({
      options: [
        { id: existingSuffixed, label: 'Existing', actions: [ACTION] },
        { id: maxId, label: 'First', actions: [ACTION] },
        { id: maxId, label: 'Second', actions: [ACTION] },
      ],
    })
    const ids = listProposalOptionIds(envelope)
    expect(new Set(ids).size).toBe(3)
    expect(ids).toEqual([existingSuffixed, maxId, `${'y'.repeat(98)}_3`])
  })

  test('bounds are clamped, not rejected — a long rationale must not lose the whole proposal', () => {
    const envelope = normalizeProposalEnvelope({ options: [{ actions: [ACTION], confidence: 4 }], rationale: 'x'.repeat(5000) })
    expect(agentProposalSchema.safeParse(envelope).success).toBe(true)
    expect(envelope.rationale).toHaveLength(2000)
    expect(envelope.options[0].confidence).toBe(1)
  })

  test('anything that is not a proposal at all yields an empty option set', () => {
    expect(normalizeProposalEnvelope(null)).toEqual({ options: [] })
    expect(normalizeProposalEnvelope('text')).toEqual({ options: [] })
    expect(normalizeProposalEnvelope({ decision: 'approve' })).toEqual({ options: [] })
  })
})

describe('shapeResult — the proposal write boundary', () => {
  test('persists the envelope of a proposal outcome', () => {
    const shaped = shapeResult('proposal', { proposal: { options: [{ actions: [ACTION] }], rationale: 'r' } }, 'agent.x')
    expect(shaped).toEqual({
      kind: 'proposal',
      proposal: { options: [{ id: 'primary_1', label: 'agent.x', actions: [ACTION] }], rationale: 'r' },
    })
  })

  test('fails loudly on a pre-envelope outcome instead of persisting an empty option set', () => {
    expect(() =>
      shapeResult('proposal', { proposal: { actions: [ACTION], confidence: 0.9, rationale: 'r' } }, 'agent.x'),
    ).toThrow(AgentOutputInvalidError)
  })
})

describe('derived envelope confidence', () => {
  const envelope = {
    options: [
      { id: 'low', label: 'Low', actions: [ACTION], confidence: 0.2 },
      { id: 'high', label: 'High', actions: [ACTION], confidence: 0.9 },
    ],
  }

  test('ranks highest confidence first; a declared-none option ranks as zero', () => {
    const ranked = rankProposalOptions([
      { id: 'none', label: 'None', actions: [ACTION] },
      { id: 'some', label: 'Some', actions: [ACTION], confidence: 0.1 },
    ])
    expect(ranked.map((option) => option.id)).toEqual(['some', 'none'])
  })

  test('before a verdict it is the LEADER option', () => {
    expect(deriveEnvelopeConfidence(envelope)).toBe(0.9)
    expect(leadProposalOption(envelope)?.id).toBe('high')
  })

  test('after a verdict it is the CHOSEN option', () => {
    expect(deriveEnvelopeConfidence(envelope, 'low')).toBe(0.2)
  })

  test('null when no option declares one — the column must not invent certainty', () => {
    expect(deriveEnvelopeConfidence({ options: [{ id: 'a', label: 'A', actions: [ACTION] }] })).toBeNull()
    expect(deriveEnvelopeConfidence({ options: [] })).toBeNull()
  })

  test('a top-level confidence outside any option is ignored', () => {
    expect(deriveEnvelopeConfidence({ confidence: 0.83 })).toBeNull()
  })

  test('an unknown option id resolves to no confidence rather than the leader', () => {
    expect(deriveEnvelopeConfidence(envelope, 'nope')).toBeNull()
  })
})

describe('reading and editing one option', () => {
  const envelope = {
    options: [
      { id: 'a', label: 'A', actions: [ACTION], confidence: 0.9 },
      { id: 'b', label: 'B', actions: [{ type: 'notify', payload: {} }], confidence: 0.5 },
    ],
    rationale: 'set',
  }

  test('the plan that runs is the chosen option’s, or the leader’s absent a choice', () => {
    expect(readProposalActions(envelope)).toEqual([ACTION])
    expect(readProposalActions(envelope, 'b')).toEqual([{ type: 'notify', payload: {} }])
  })

  test('an edit replaces ONE option’s plan and preserves the rest of the testimony', () => {
    const edited = replaceOptionActions(envelope, [{ type: 'set_stage', payload: { stage: 'lost' } }], 'a')
    expect(edited.options[0].actions).toEqual([{ type: 'set_stage', payload: { stage: 'lost' } }])
    expect(edited.options[0].confidence).toBe(0.9)
    expect(edited.options[1]).toEqual(envelope.options[1])
    expect(edited.rationale).toBe('set')
  })
})

describe('selectProposalPayloadOption — workflow handoff narrowing', () => {
  test('narrows options to the chosen option while preserving top-level custom fields and raw payload immutability', () => {
    const raw = {
      options: [
        { id: 'advance', label: 'Advance', actions: [{ type: 'set_stage', payload: { stage: 'won' } }], confidence: 0.2 },
        {
          id: 'hold',
          label: 'Hold',
          actions: [{ type: 'set_stage', payload: { stage: 'on_hold' } }],
          confidence: 0.9,
          customMeta: 'keep-option-field',
        },
      ],
      rationale: 'Keep deal in hold',
      riskScore: 42,
      customTag: 'from-custom-agent',
    }

    const narrowed = selectProposalPayloadOption(raw, 'hold') as Record<string, unknown>

    expect(narrowed).toEqual({
      options: [
        {
          id: 'hold',
          label: 'Hold',
          actions: [{ type: 'set_stage', payload: { stage: 'on_hold' } }],
          confidence: 0.9,
          customMeta: 'keep-option-field',
        },
      ],
      rationale: 'Keep deal in hold',
      riskScore: 42,
      customTag: 'from-custom-agent',
    })
    // Original payload kept intact for DB audit row.
    expect(raw.options).toHaveLength(2)
  })

  test('matches model-omitted option ids using the same primary_N numbering as normalizeProposalEnvelope', () => {
    const raw = {
      options: [
        { actions: [{ type: 'set_stage', payload: { stage: 'first' } }], confidence: 0.1 },
        { actions: [{ type: 'set_stage', payload: { stage: 'second' } }], confidence: 0.99 },
      ],
      customField: 'preserved',
    }

    const narrowed = selectProposalPayloadOption(raw, 'primary_2', 'custom.agent') as {
      options: Array<{ id: string; label: string; actions: Array<{ payload: Record<string, unknown> }> }>
      customField: string
    }

    expect(narrowed.customField).toBe('preserved')
    expect(narrowed.options).toHaveLength(1)
    expect(narrowed.options[0].id).toBe('primary_2')
    expect(narrowed.options[0].label).toBe('custom.agent')
    expect(narrowed.options[0].actions[0].payload).toEqual({ stage: 'second' })
  })

  test('matches deduplicated 100-char option ids and encrypted JSON string payloads', () => {
    const maxId = 'z'.repeat(100)
    const rawJson = JSON.stringify({
      options: [
        { id: maxId, label: 'First', actions: [{ type: 'set_stage', payload: { stage: 'first' } }] },
        { id: maxId, label: 'Second', actions: [{ type: 'set_stage', payload: { stage: 'second' } }] },
      ],
      rationale: 'encrypted-roundtrip',
    })

    const secondId = `${'z'.repeat(98)}_2`
    const narrowed = selectProposalPayloadOption(rawJson, secondId) as {
      options: Array<{ id: string; actions: Array<{ payload: Record<string, unknown> }> }>
      rationale: string
    }

    expect(narrowed.rationale).toBe('encrypted-roundtrip')
    expect(narrowed.options).toHaveLength(1)
    expect(narrowed.options[0].id).toBe(secondId)
    expect(narrowed.options[0].actions[0].payload).toEqual({ stage: 'second' })
  })

  test('strips invalid raw rationale/confidence fields while keeping custom option extras', () => {
    const raw = {
      options: [
        {
          id: 'opt_1',
          label: 'Option 1',
          actions: [ACTION],
          rationale: '   ',
          confidence: 'not-a-number',
          customFlag: true,
        },
      ],
    }

    const narrowed = selectProposalPayloadOption(raw, 'opt_1') as {
      options: Array<Record<string, unknown>>
    }

    expect(narrowed.options).toHaveLength(1)
    expect(narrowed.options[0]).toEqual({
      id: 'opt_1',
      label: 'Option 1',
      actions: [ACTION],
      customFlag: true,
    })
    expect(narrowed.options[0]).not.toHaveProperty('rationale')
    expect(narrowed.options[0]).not.toHaveProperty('confidence')
  })

  test('leaves rejected/null selection untouched and fails closed when a non-empty selectedOptionId is missing', () => {
    const raw = {
      options: [
        { id: 'advance', label: 'Advance', actions: [ACTION] },
        { id: 'hold', label: 'Hold', actions: [{ type: 'notify', payload: {} }] },
      ],
      rationale: 'r',
    }

    expect(selectProposalPayloadOption(raw, null)).toBe(raw)
    expect(selectProposalPayloadOption(raw, undefined)).toBe(raw)
    expect(selectProposalPayloadOption(raw, 'nonexistent')).toEqual({
      options: [],
      rationale: 'r',
    })
  })
})

// W2's Migration20260811090000 was absorbed by the W1 migration squash
// (2026-08-11-triggered-process-model.md §Migrations). Its `agent_proposals`
// halves are now create-table DDL plus a backfill over a table created empty, so
// only the schema survives as an assertion. Its rewrite of CORE
// `workflow_definitions` / `workflow_definition_drafts` rows is NOT absorbable —
// those tables belong to another module — and is carried into the squash
// verbatim, still asserted here unchanged.
describe('the envelope columns and the outputMapping rewrite in migrations', () => {
  const sql = readMigrationsSql('up')

  test('declares both columns', () => {
    expect(sql).toContain('"selected_option_id" varchar(100) null')
    expect(sql).toContain('"auto_disposition_block" varchar(20) null')
  })

  test('rewrites persisted INVOKE_AGENT outputMapping dot-paths in both definition tables', () => {
    expect(sql).toContain(`'"proposalPayload.actions'`)
    expect(sql).toContain(`'"proposalPayload.options[0].actions'`)
    expect(sql).toContain('workflow_definitions')
    expect(sql).toContain('workflow_definition_drafts')
  })

  test('guards that reach into core tables with to_regclass', () => {
    expect(sql).toContain(`to_regclass('public.workflow_definitions')`)
    expect(sql).toContain(`to_regclass('public.workflow_definition_drafts')`)
  })

  test('reverses the outputMapping rewrite on down()', () => {
    const down = readMigrationsSql('down')
    expect(down).toContain(`'"proposalPayload.options[0].actions'`)
    expect(down).toContain(`'"proposalPayload.actions'`)
  })
})
