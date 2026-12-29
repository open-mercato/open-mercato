/** @jest-environment node */
import { buildManagedProposalSchema, defaultResearchSchema } from '../components/authoring/types'
import {
  extractProposalPayloadSchema,
  objectSchemaToVisualFields,
  outcomeSchemaToVisualFields,
  updateProposalAllowedActions,
  validateOutcomeSchemaClient,
  visualFieldsToObjectSchema,
} from '../components/authoring/schemaValidation'
import { mapAgent, mapAgentDetail, mapRun } from '../components/types'
import { readTracesUrlFilters } from '../components/tracesUrlFilters'

describe('UI-defined agents client helpers (Phase 3)', () => {
  it('round-trips research visual fields to JSON Schema with sibling nullable: true', () => {
    const base = defaultResearchSchema()
    const fields = objectSchemaToVisualFields(base)
    expect(fields).not.toBeNull()
    fields!.push({
      id: 'f-score',
      name: 'score',
      type: 'number',
      required: false,
      nullable: true,
      minimum: '0',
      maximum: '100',
    })
    const rebuilt = visualFieldsToObjectSchema(fields!)
    expect(rebuilt).toEqual({
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Short summary of findings' },
        score: { type: 'number', nullable: true, minimum: 0, maximum: 100 },
      },
      required: ['summary'],
      additionalProperties: false,
    })
    expect(validateOutcomeSchemaClient(rebuilt, 'research', [])).toEqual([])
  })

  it('builds a valid managed proposal envelope bound to allowedActions and rejects open type when narrowed', () => {
    const payloadSchema = {
      type: 'object',
      properties: { note: { type: 'string' } },
      required: ['note'],
      additionalProperties: false,
    }
    const singleActionEnvelope = buildManagedProposalSchema(payloadSchema, ['customers.notes.create'])
    expect(validateOutcomeSchemaClient(singleActionEnvelope, 'proposal', ['customers.notes.create'])).toEqual([])
    expect(extractProposalPayloadSchema(singleActionEnvelope)).toEqual(payloadSchema)

    const multiActionEnvelope = buildManagedProposalSchema(payloadSchema, [
      'customers.notes.create',
      'SEND_EMAIL',
    ])
    expect(
      validateOutcomeSchemaClient(multiActionEnvelope, 'proposal', ['customers.notes.create', 'SEND_EMAIL']),
    ).toEqual([])

    const unrestrictedEnvelope = buildManagedProposalSchema(payloadSchema, [])
    expect(validateOutcomeSchemaClient(unrestrictedEnvelope, 'proposal', [])).toEqual([])
    // When allowedActions is set, open string type fails closed
    expect(
      validateOutcomeSchemaClient(unrestrictedEnvelope, 'proposal', ['customers.notes.create']).length,
    ).toBeGreaterThan(0)
  })

  it.each([
    { type: 'string', const: 'approved' },
    { type: 'string', minLength: 3 },
    { type: 'array', minItems: 1, items: { type: 'string' } },
    { type: 'array', items: { type: 'string', enum: ['a', 'b'] } },
    { type: 'string', enum: ['one,two', 'three'] },
  ])('keeps constraints outside the visual representation in JSON-only mode: %j', (field) => {
    const schema = {
      type: 'object',
      properties: { value: field },
      required: ['value'],
      additionalProperties: false,
    }
    expect(objectSchemaToVisualFields(schema)).toBeNull()
    expect(schema.properties.value).toEqual(field)
  })

  it('keeps root metadata and customized proposal envelopes in JSON-only mode', () => {
    expect(objectSchemaToVisualFields({ ...defaultResearchSchema(), description: 'Preserve this contract' })).toBeNull()
    const envelope = buildManagedProposalSchema(defaultResearchSchema(), [])
    expect(outcomeSchemaToVisualFields(envelope, 'proposal', [])).not.toBeNull()
    expect(outcomeSchemaToVisualFields({ ...envelope, description: 'Reviewed envelope' }, 'proposal', [])).toBeNull()
  })

  it('updates proposal action constraints without rebuilding customized schema nodes', () => {
    const schema = {
      ...buildManagedProposalSchema(defaultResearchSchema(), ['old.action']),
      description: 'Preserved contract',
    }
    const updated = updateProposalAllowedActions(schema, ['new.action', 'other.action'])
    expect(updated.description).toBe('Preserved contract')
    expect(extractProposalPayloadSchema(updated)).toEqual(defaultResearchSchema())
    expect(JSON.stringify(updated)).not.toContain('old.action')
    expect(validateOutcomeSchemaClient(updated, 'proposal', ['new.action', 'other.action'])).toEqual([])
    expect(JSON.stringify(schema)).toContain('old.action')
  })

  it('preserves source=ui, version, stale, and instructionsRedacted in mapAgent / mapAgentDetail and draft in mapRun / tracesUrlFilters', () => {
    const mapped = mapAgent({
      id: 'custom.demo',
      label: 'Demo UI Agent',
      description: 'desc',
      resultKind: 'research',
      runtime: 'native',
      source: 'ui',
      version: 2,
      stale: true,
      staleReason: 'tool removed',
      tools: [],
      skills: [],
      invocable: true,
    })
    expect(mapped?.source).toBe('ui')
    expect(mapped?.version).toBe(2)
    expect(mapped?.stale).toBe(true)

    const detail = mapAgentDetail({
      id: 'custom.demo',
      moduleId: 'agent_orchestrator',
      label: 'Demo UI Agent',
      description: 'desc',
      resultKind: 'research',
      runtime: 'native',
      source: 'ui',
      version: 2,
      instructions: '',
      instructionsRedacted: true,
      tools: [],
      skills: [],
      skillDetails: [],
      subAgents: [],
      integrityRules: [],
    })
    expect(detail?.source).toBe('ui')
    expect(detail?.instructionsRedacted).toBe(true)

    const run = mapRun({ id: 'r-1', agent_id: 'custom.demo', source: 'draft', status: 'ok' })
    expect(run?.source).toBe('draft')

    const filters = readTracesUrlFilters(new URLSearchParams('source=draft&agent=custom.demo'))
    expect(filters.source).toBe('draft')
    expect(filters.agent).toBe('custom.demo')
  })
})
