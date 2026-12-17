import { MetadataStorage } from '@mikro-orm/core'
import { TenantDataEncryptionService, parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { KmsService, TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import { defaultEncryptionMaps } from '../encryption'
import * as agentOrchestratorEntities from '../data/entities'

/**
 * `defaultEncryptionMaps` keys every entry by a PLAIN STRING `entityId` and a
 * plain string column name. Nothing in the type system connects either to the
 * ORM entity it names, so an entity or column rename that forgets the map fails
 * SILENTLY and in green CI: the affected columns start persisting in plaintext
 * while every previously-encrypted row becomes undecryptable.
 *
 * That is exactly what the `agent_task_*` → `agent_process_*` rename could have
 * done to `input`, `input_defaults` and `failure_reason` — all PII-bearing. This
 * guard closes the hole for the NEXT rename.
 */

const MODULE_ID = 'agent_orchestrator'

/** Mirrors `toSnake` in `packages/cli/src/lib/utils.ts`, which derives every entity id. */
function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/\W+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/(?:^_+|_+$)/g, '')
    .toLowerCase()
}

type EntityMetadataLike = {
  className?: string
  properties?: Record<string, { name?: string; fieldName?: string }>
}

/**
 * entityId → the set of database column names the ORM declares for it. The
 * decorator only records `fieldName` when the column name differs from the
 * property name, so an unset one falls back to the underscore naming strategy.
 */
function collectRegisteredEntities(): Map<string, Set<string>> {
  // Importing the module runs its @Entity decorators, which populate the storage.
  void agentOrchestratorEntities
  const registered = new Map<string, Set<string>>()
  for (const meta of Object.values(MetadataStorage.getMetadata()) as EntityMetadataLike[]) {
    if (!meta.className) continue
    const columns = new Set<string>()
    for (const [propertyName, property] of Object.entries(meta.properties ?? {})) {
      columns.add(property.fieldName ?? toSnake(property.name ?? propertyName))
    }
    registered.set(`${MODULE_ID}:${toSnake(meta.className)}`, columns)
  }
  return registered
}

describe('agent_orchestrator encryption maps', () => {
  const registered = collectRegisteredEntities()

  it('declares at least the entities this module is known to encrypt', () => {
    expect(registered.has('agent_orchestrator:process_definition')).toBe(true)
    expect(registered.has('agent_orchestrator:process_instance')).toBe(true)
    expect(defaultEncryptionMaps.length).toBeGreaterThan(0)
  })

  it.each(defaultEncryptionMaps.map((map) => [map.entityId, map] as const))(
    'resolves %s to a registered entity',
    (entityId, map) => {
      const columns = registered.get(entityId)
      expect(columns).toBeDefined()
      const unknownFields = map.fields
        .map((field) => (typeof field === 'string' ? field : field.field))
        .filter((field) => !columns?.has(field))
      expect(unknownFields).toEqual([])
    },
  )

  it('keeps the renamed process entities encrypted on exactly the PII columns', () => {
    const byEntityId = new Map(defaultEncryptionMaps.map((map) => [map.entityId, map]))
    const fieldsOf = (entityId: string) =>
      (byEntityId.get(entityId)?.fields ?? []).map((field) =>
        typeof field === 'string' ? field : field.field,
      )

    expect(fieldsOf('agent_orchestrator:process_definition')).toEqual(['input_defaults'])
    // The execution read model absorbed what the deleted run ledger carried, so
    // its map must have absorbed the ledger's columns too — `input` and
    // `failure_reason` alongside the projection's own `subject_title` and the
    // free-form `subject_facets` display extras.
    expect(fieldsOf('agent_orchestrator:process_instance')).toEqual([
      'input',
      'failure_reason',
      'subject_title',
      'subject_facets',
    ])
    // Every retired entity id is gone: an `entityId` left behind on a renamed
    // entity persists its columns in PLAINTEXT while existing rows become
    // undecryptable, and nothing but this test would notice.
    for (const retired of [
      'agent_orchestrator:agent_task_definition',
      'agent_orchestrator:agent_task_run',
      'agent_orchestrator:agent_process_definition',
      'agent_orchestrator:agent_process_run',
      'agent_orchestrator:agent_process',
    ]) {
      expect(byEntityId.has(retired)).toBe(false)
    }
  })

  it('encrypts PII fields on agent_correction, agent_run_session, agent_run, and agent_tool_call', () => {
    const byEntityId = new Map(defaultEncryptionMaps.map((map) => [map.entityId, map]))
    const fieldsOf = (entityId: string) =>
      (byEntityId.get(entityId)?.fields ?? []).map((field) =>
        typeof field === 'string' ? field : field.field,
      )

    expect(fieldsOf('agent_orchestrator:agent_correction')).toEqual(
      expect.arrayContaining(['proposed_value', 'corrected_value', 'reason']),
    )
    expect(fieldsOf('agent_orchestrator:agent_run_session')).toEqual(
      expect.arrayContaining(['outcome']),
    )
    expect(fieldsOf('agent_orchestrator:agent_run')).toEqual(
      expect.arrayContaining(['input', 'output', 'error_message']),
    )
    expect(fieldsOf('agent_orchestrator:agent_tool_call')).toEqual(
      expect.arrayContaining(['request_summary', 'response_summary', 'error_message']),
    )
    expect(fieldsOf('agent_orchestrator:agent_proposal')).toEqual(
      expect.arrayContaining(['payload', 'disposition_reason']),
    )
    expect(fieldsOf('agent_orchestrator:agent_run_review')).toEqual(
      expect.arrayContaining(['note']),
    )
  })

  it('encrypts frozen eval-set manifests and the suite-run mock summary', () => {
    const byEntityId = new Map(defaultEncryptionMaps.map((map) => [map.entityId, map]))
    const fieldsOf = (entityId: string) =>
      (byEntityId.get(entityId)?.fields ?? []).map((field) =>
        typeof field === 'string' ? field : field.field,
      )

    expect(fieldsOf('agent_orchestrator:agent_eval_set_snapshot')).toEqual(['manifest'])
    expect(fieldsOf('agent_orchestrator:agent_eval_suite_run')).toEqual(['summary', 'mock_summary'])
  })

  describe('real TenantDataEncryptionService round-trip for newly covered PII fields', () => {
    const TENANT_ID = '11111111-1111-4111-8111-111111111111'
    const ORG_ID = '22222222-2222-4222-8222-222222222222'
    const DEK: TenantDek = { tenantId: TENANT_ID, key: Buffer.alloc(32, 9).toString('base64'), fetchedAt: Date.now() }
    const originalToggle = process.env.TENANT_DATA_ENCRYPTION

    function buildService() {
      const execute = async (sql: string, params: unknown[]) => {
        const entityId = /entity_id = \?/.test(sql) ? params[0] : null
        return defaultEncryptionMaps
          .filter((map) => entityId === null || map.entityId === entityId)
          .map((map) => ({
            entity_id: map.entityId,
            tenant_id: null,
            organization_id: null,
            fields_json: map.fields,
          }))
      }
      const kms: KmsService = {
        isHealthy: () => true,
        getTenantDek: async () => DEK,
        createTenantDek: async () => DEK,
      }
      return new TenantDataEncryptionService({ execute } as never, { kms, isolatedKeyCache: true })
    }

    beforeEach(() => {
      process.env.TENANT_DATA_ENCRYPTION = 'true'
    })

    afterEach(() => {
      if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = originalToggle
    })

    it('encrypts and decrypts agent_correction, agent_run_session, agent_run.error_message, and agent_tool_call.error_message', async () => {
      const service = buildService()

      const correction = {
        proposed_value: { customerEmail: 'alice@example.com', stage: 'proposal' },
        corrected_value: { customerEmail: 'alice@example.com', stage: 'negotiation' },
        reason: 'Customer Alice confirmed pricing over phone',
      }
      const encCorrection = await service.encryptEntityPayload(
        'agent_orchestrator:agent_correction',
        correction,
        TENANT_ID,
        ORG_ID,
      )
      expect(typeof encCorrection.proposed_value).toBe('string')
      expect(String(encCorrection.proposed_value)).not.toContain('alice@example.com')
      expect(String(encCorrection.corrected_value)).not.toContain('alice@example.com')
      expect(String(encCorrection.reason)).not.toContain('Alice')
      const decCorrection = await service.decryptEntityPayload(
        'agent_orchestrator:agent_correction',
        encCorrection,
        TENANT_ID,
        ORG_ID,
      )
      expect(parseDecryptedFieldValue(decCorrection.proposed_value)).toEqual(correction.proposed_value)
      expect(parseDecryptedFieldValue(decCorrection.corrected_value)).toEqual(correction.corrected_value)
      expect(decCorrection.reason).toBe(correction.reason)

      const session = { outcome: { kind: 'proposal', customer: 'Bob Smith', amount: 4200 } }
      const encSession = await service.encryptEntityPayload(
        'agent_orchestrator:agent_run_session',
        session,
        TENANT_ID,
        ORG_ID,
      )
      expect(typeof encSession.outcome).toBe('string')
      expect(String(encSession.outcome)).not.toContain('Bob Smith')
      const decSession = await service.decryptEntityPayload(
        'agent_orchestrator:agent_run_session',
        encSession,
        TENANT_ID,
        ORG_ID,
      )
      expect(parseDecryptedFieldValue(decSession.outcome)).toEqual(session.outcome)

      const run = { error_message: 'Validation failed on IBAN PL61109010140000071219812874' }
      const encRun = await service.encryptEntityPayload('agent_orchestrator:agent_run', run, TENANT_ID, ORG_ID)
      expect(String(encRun.error_message)).not.toContain('PL611090')
      const decRun = await service.decryptEntityPayload('agent_orchestrator:agent_run', encRun, TENANT_ID, ORG_ID)
      expect(decRun.error_message).toBe(run.error_message)

      const toolCall = { error_message: 'Downstream rejected SSN 123-45-6789' }
      const encToolCall = await service.encryptEntityPayload(
        'agent_orchestrator:agent_tool_call',
        toolCall,
        TENANT_ID,
        ORG_ID,
      )
      expect(String(encToolCall.error_message)).not.toContain('123-45-6789')
      const decToolCall = await service.decryptEntityPayload(
        'agent_orchestrator:agent_tool_call',
        encToolCall,
        TENANT_ID,
        ORG_ID,
      )
      expect(decToolCall.error_message).toBe(toolCall.error_message)

      const proposal = { disposition_reason: 'Customer Alice asked to hold the renewal' }
      const encProposal = await service.encryptEntityPayload(
        'agent_orchestrator:agent_proposal',
        proposal,
        TENANT_ID,
        ORG_ID,
      )
      expect(String(encProposal.disposition_reason)).not.toContain('Alice')
      const decProposal = await service.decryptEntityPayload(
        'agent_orchestrator:agent_proposal',
        encProposal,
        TENANT_ID,
        ORG_ID,
      )
      expect(decProposal.disposition_reason).toBe(proposal.disposition_reason)

      const review = { note: 'Reviewed with customer Alice regarding ticket #991' }
      const encReview = await service.encryptEntityPayload(
        'agent_orchestrator:agent_run_review',
        review,
        TENANT_ID,
        ORG_ID,
      )
      expect(String(encReview.note)).not.toContain('Alice')
      const decReview = await service.decryptEntityPayload(
        'agent_orchestrator:agent_run_review',
        encReview,
        TENANT_ID,
        ORG_ID,
      )
      expect(decReview.note).toBe(review.note)
    })
  })
})
