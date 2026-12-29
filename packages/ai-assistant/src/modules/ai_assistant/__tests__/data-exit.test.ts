import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import aiAssistantDataExit from '../data-exit'
import aiAssistantEncryptionMaps from '../encryption'
import { CANONICAL_PROMPT_SECTIONS, RESERVED_OVERRIDE_KEYS } from '../lib/prompt-override-merge'
import aiAssistantPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const API_KEY_ID = '44444444-4444-4444-8444-444444444444'
const ATTACHMENT_ID = '55555555-5555-4555-8555-555555555555'
const RUN_ID = '66666666-6666-4666-8666-666666666666'
const TURN_ID = '77777777-7777-4777-8777-777777777777'
const SESSION_ID = '88888888-8888-4888-8888-888888888888'
const PENDING_ACTION_ID = '99999999-9999-4999-8999-999999999999'

const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const REVIEWED_SECRET_LIKE_COLUMNS = new Set([
  'input_tokens',
  'output_tokens',
  'cached_input_tokens',
  'reasoning_tokens',
  'loop_max_tokens',
  'agent_definition_hash',
  'system_prompt_hash',
])

const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set([
  'allowed_override_providers',
  'loop_active_tools_json',
  'allowed_providers',
  'attachment_ids',
])

const EXPECTED_ENTITIES = [
  'ai_assistant:ai_agent_mutation_policy_override',
  'ai_assistant:ai_agent_prompt_override',
  'ai_assistant:ai_agent_run',
  'ai_assistant:ai_agent_run_step',
  'ai_assistant:ai_agent_run_tool_call',
  'ai_assistant:ai_agent_runtime_override',
  'ai_assistant:ai_chat_conversation',
  'ai_assistant:ai_chat_conversation_participant',
  'ai_assistant:ai_chat_message',
  'ai_assistant:ai_mcp_tool_policy',
  'ai_assistant:ai_moderation_flag',
  'ai_assistant:ai_pending_action',
  'ai_assistant:ai_tenant_model_allowlist',
  'ai_assistant:ai_token_usage_daily',
  'ai_assistant:ai_token_usage_event',
]

type SnapshotColumn = {
  type: string
  nullable?: boolean
}

type SnapshotTable = {
  name: string
  columns: Record<string, SnapshotColumn>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadAiAssistantOrmAndSnapshot() {
  const entitiesPath = path.resolve(__dirname, '../data/entities.ts')
  const snapshotPath = path.resolve(__dirname, '../migrations/.snapshot-open-mercato.json')
  const src = fs.readFileSync(entitiesPath, 'utf8')
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { tables: SnapshotTable[] }
  const snapshotByTable = new Map(snapshot.tables.map((table) => [table.name, table]))

  const entityRe = /@Entity\(\{\s*tableName:\s*['"]([^'"]+)['"]\s*\}\)[\s\S]*?export class (\w+)/g
  const entities: Array<{ entityId: string; className: string; tableName: string; table: SnapshotTable }> = []
  let match: RegExpExecArray | null
  while ((match = entityRe.exec(src)) !== null) {
    const [, tableName, className] = match
    const table = snapshotByTable.get(tableName)
    if (!table) {
      throw new Error(`Missing migration snapshot table for ${className} (${tableName})`)
    }
    entities.push({
      entityId: `ai_assistant:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('ai_assistant data-exit GDPR return declaration', () => {
  it('validates against the shared contract, stays strictly declarative, and preserves privacy and encryption registrations', () => {
    const validated = validateDataExitDeclaration('ai_assistant', aiAssistantDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'ai_assistant', declaration: aiAssistantDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('ai_assistant')

    // Preserves standard Data Exit parity: no custom strategies, exclusions, denyFields, or tenant-shared opt-in.
    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    // Attachment binaries are owned and enumerated by the `attachments` module; ai_assistant owns no external storage files.
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/@open-mercato\/enterprise/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy and encryption registrations unchanged.
    expect(aiAssistantPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'ai_assistant.conversations',
        handler: 'aiAssistantPrivacyHandler',
        eraseMode: 'delete',
        retentionSetting: 'ai_assistant.retention.conversationDays',
      }),
    ])
    expect(Object.keys(aiAssistantPrivacy.exemptTables ?? {}).sort()).toEqual([
      'ai_agent_mutation_policy_overrides',
      'ai_agent_prompt_overrides',
      'ai_agent_runtime_overrides',
      'ai_mcp_tool_policies',
      'ai_tenant_model_allowlists',
      'ai_token_usage_daily',
    ])
    expect(aiAssistantEncryptionMaps.map((entry) => entry.entityId).sort()).toEqual([
      'ai_assistant:ai_agent_run',
      'ai_assistant:ai_agent_run_step',
      'ai_assistant:ai_agent_run_tool_call',
      'ai_assistant:ai_chat_conversation',
      'ai_assistant:ai_chat_message',
      'ai_assistant:ai_pending_action',
    ])
  })

  it('covers 100% of ai_assistant ORM entities and snapshot tables with strict tenant/org scoping and safe allowlists', () => {
    const { entities, snapshotTables } = loadAiAssistantOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(15)

    const declaredEntities = aiAssistantDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    const hashFieldsByEntity = new Map<string, Set<string>>()
    for (const map of aiAssistantEncryptionMaps) {
      hashFieldsByEntity.set(
        map.entityId,
        new Set(map.fields.flatMap((field) => (field.hashField ? [field.hashField] : []))),
      )
    }

    const forbiddenColumnsByEntity: Record<string, string[]> = {
      'ai_assistant:ai_agent_runtime_override': [
        'base_url',
        'allowed_override_models_by_provider',
        'loop_stop_when_json',
      ],
      'ai_assistant:ai_tenant_model_allowlist': ['allowed_models_by_provider'],
      'ai_assistant:ai_chat_message': ['client_message_id', 'ui_parts', 'files_metadata'],
      'ai_assistant:ai_pending_action': [
        'idempotency_key',
        'correlation_id',
        'normalized_input',
        'field_diff',
        'records',
        'failed_records',
      ],
      'ai_assistant:ai_moderation_flag': ['categories'],
      'ai_assistant:ai_agent_run': ['correlation_id', 'system_prompt', 'citations', 'error_message'],
      'ai_assistant:ai_agent_run_tool_call': ['args', 'result', 'error_message'],
    }

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))
      const entityHashes = hashFieldsByEntity.get(entry.entityId) ?? new Set<string>()
      const forbidden = new Set(forbiddenColumnsByEntity[entry.entityId] ?? [])

      // Every ai_assistant table carries non-null tenant_id and nullable organization_id.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(entry.table.columns.tenant_id.nullable).toBe(false)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(entry.table.columns.organization_id.nullable).toBe(true)

      const nestedKeys = new Set(Object.keys(policy.allowNestedPaths ?? {}))

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(forbidden.has(field)).toBe(false)
        expect(entityHashes.has(field)).toBe(false)
        expect(nestedKeys.has(field)).toBe(false)
        if (SECRET_COLUMN_PATTERN.test(field)) {
          expect(REVIEWED_SECRET_LIKE_COLUMNS.has(field)).toBe(true)
        }
        if (/^jsonb?$/.test(entry.table.columns[field].type)) {
          expect(ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS.has(field)).toBe(true)
        }
      }

      for (const [col, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(physicalColumns.has(col)).toBe(true)
        expect(/^jsonb?$/.test(entry.table.columns[col].type)).toBe(true)
        expect(paths.length).toBeGreaterThan(0)
        for (const leafPath of paths) {
          for (const segment of leafPath.split('.')) {
            expect(SECRET_COLUMN_PATTERN.test(segment)).toBe(false)
          }
        }
      }
    }

    // Prompt override section allowlist must strictly track non-reserved canonical prompt sections.
    const expectedPromptSections = CANONICAL_PROMPT_SECTIONS.filter(
      (section) => !RESERVED_OVERRIDE_KEYS.includes(section),
    )
    expect(declaredEntities['ai_assistant:ai_agent_prompt_override'].allowNestedPaths?.sections).toEqual(
      expectedPromptSections,
    )
  })

  it('projects conversations, decrypted messages, and pending actions with attachment links while omitting opaque payloads and diagnostics', () => {
    const convResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        conversation_id: 'conv-fixture-001',
        agent_id: 'sales.assistant',
        owner_user_id: USER_ID,
        title: 'Decrypted conversation title',
        status: 'open',
        visibility: 'private',
        page_context: {
          pageId: 'customers.people',
          entityType: 'customers:person',
          recordId: 'rec-1',
          source: 'chat',
          passthroughSecret: 'OMIT_PASSTHROUGH',
          nestedExtra: { hidden: true },
        },
        last_message_at: '2026-12-10T10:00:00.000Z',
        imported_from_local_at: null,
        created_at: '2026-12-10T09:55:00.000Z',
        updated_at: '2026-12-10T10:00:00.000Z',
        deleted_at: null,
      },
      aiAssistantDataExit.gdprReturn!.entities!['ai_assistant:ai_chat_conversation'],
    )
    expect(convResult.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      conversation_id: 'conv-fixture-001',
      agent_id: 'sales.assistant',
      owner_user_id: USER_ID,
      title: 'Decrypted conversation title',
      status: 'open',
      visibility: 'private',
      page_context: {
        pageId: 'customers.people',
        entityType: 'customers:person',
        recordId: 'rec-1',
        source: 'chat',
      },
      last_message_at: '2026-12-10T10:00:00.000Z',
      imported_from_local_at: null,
      created_at: '2026-12-10T09:55:00.000Z',
      updated_at: '2026-12-10T10:00:00.000Z',
      deleted_at: null,
    })
    expect(convResult.omittedFields).toEqual(['tenant_id'])
    expect(convResult.omittedNestedPaths).toEqual([
      'page_context.nestedExtra.hidden',
      'page_context.passthroughSecret',
    ])

    const msgResult = projectGdprReturnRecord(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        conversation_id: 'conv-fixture-001',
        client_message_id: 'client-dedupe-1',
        role: 'assistant',
        content: 'Decrypted assistant response',
        ui_parts: [{ componentId: 'card', props: { internal: 'OMIT_UI_PART' } }],
        attachment_ids: [ATTACHMENT_ID],
        files_metadata: [{ id: ATTACHMENT_ID, name: 'doc.pdf', signedUrl: 'OMIT_FILE_META' }],
        model: 'gpt-4o-mini',
        metadata: { runId: RUN_ID, internalTrace: 'OMIT_METADATA_KEY' },
        created_by_user_id: USER_ID,
        created_at: '2026-12-10T10:00:00.000Z',
        updated_at: '2026-12-10T10:00:00.000Z',
        deleted_at: null,
      },
      aiAssistantDataExit.gdprReturn!.entities!['ai_assistant:ai_chat_message'],
    )
    expect(msgResult.projected).toEqual({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      organization_id: ORG_ID,
      conversation_id: 'conv-fixture-001',
      role: 'assistant',
      content: 'Decrypted assistant response',
      attachment_ids: [ATTACHMENT_ID],
      model: 'gpt-4o-mini',
      metadata: { runId: RUN_ID },
      created_by_user_id: USER_ID,
      created_at: '2026-12-10T10:00:00.000Z',
      updated_at: '2026-12-10T10:00:00.000Z',
      deleted_at: null,
    })
    expect(msgResult.omittedFields).toEqual([
      'client_message_id',
      'files_metadata',
      'tenant_id',
      'ui_parts',
    ])
    expect(msgResult.omittedNestedPaths).toEqual(['metadata.internalTrace'])
    expect(JSON.stringify(msgResult.projected)).not.toContain('OMIT_')

    const pendingResult = projectGdprReturnRecord(
      {
        id: PENDING_ACTION_ID,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        agent_id: 'sales.assistant',
        tool_name: 'customers.update_person',
        conversation_id: 'conv-fixture-001',
        target_entity_type: 'customers:person',
        target_record_id: 'person-1',
        normalized_input: { email: 'OMIT_RAW_INPUT' },
        field_diff: [{ field: 'email', before: 'OMIT_BEFORE', after: 'OMIT_AFTER' }],
        records: [{ recordId: 'person-1', entityType: 'customers:person', label: 'OMIT_BATCH' }],
        failed_records: [{ recordId: 'person-2', error: { code: 'err', message: 'OMIT_FAILED' } }],
        side_effects_summary: 'Updates 1 contact record',
        record_version: '2026-12-10T09:50:00.000Z',
        attachment_ids: [ATTACHMENT_ID],
        idempotency_key: 'idem-fixture-1',
        created_by_user_id: USER_ID,
        status: 'failed',
        queue_mode: 'inline',
        execution_result: {
          recordId: 'person-1',
          commandName: 'customers.people.update',
          error: {
            code: 'validation_failed',
            name: 'ZodError',
            message: 'OMIT_ERROR_MESSAGE',
            stack: 'OMIT_STACK_TRACE',
            input: { raw: 'OMIT_ECHOED_INPUT' },
            details: { fieldErrors: { email: ['OMIT_DETAIL'] } },
          },
        },
        created_at: '2026-12-10T09:58:00.000Z',
        expires_at: '2026-12-10T10:13:00.000Z',
        resolved_at: '2026-12-10T09:59:00.000Z',
        resolved_by_user_id: USER_ID,
        channel: 'agent',
        api_key_id: API_KEY_ID,
        correlation_id: 'corr-fixture-1',
      },
      aiAssistantDataExit.gdprReturn!.entities!['ai_assistant:ai_pending_action'],
    )
    expect(pendingResult.projected).toEqual({
      id: PENDING_ACTION_ID,
      organization_id: ORG_ID,
      agent_id: 'sales.assistant',
      tool_name: 'customers.update_person',
      conversation_id: 'conv-fixture-001',
      target_entity_type: 'customers:person',
      target_record_id: 'person-1',
      side_effects_summary: 'Updates 1 contact record',
      record_version: '2026-12-10T09:50:00.000Z',
      attachment_ids: [ATTACHMENT_ID],
      created_by_user_id: USER_ID,
      status: 'failed',
      queue_mode: 'inline',
      execution_result: {
        recordId: 'person-1',
        commandName: 'customers.people.update',
        error: {
          code: 'validation_failed',
          name: 'ZodError',
        },
      },
      created_at: '2026-12-10T09:58:00.000Z',
      expires_at: '2026-12-10T10:13:00.000Z',
      resolved_at: '2026-12-10T09:59:00.000Z',
      resolved_by_user_id: USER_ID,
      channel: 'agent',
      api_key_id: API_KEY_ID,
    })
    expect(pendingResult.omittedFields).toEqual([
      'correlation_id',
      'failed_records',
      'field_diff',
      'idempotency_key',
      'normalized_input',
      'records',
      'tenant_id',
    ])
    expect(pendingResult.omittedNestedPaths).toEqual([
      'execution_result.error.details.fieldErrors.email',
      'execution_result.error.input.raw',
      'execution_result.error.message',
      'execution_result.error.stack',
    ])
    expect(JSON.stringify(pendingResult.projected)).not.toContain('OMIT_')
  })

  it('projects overrides, runs, steps, tool calls, usage, and moderation flags while omitting URLs, maps, prompts, and raw tool payloads', () => {
    const promptOverrideResult = projectGdprReturnRecord(
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        agent_id: 'sales.assistant',
        version: 2,
        sections: {
          role: 'Sales helper',
          responseStyle: 'Concise',
          mutationPolicy: 'OMIT_RESERVED_KEY',
          customUnreviewed: 'OMIT_ARBITRARY_SECTION',
        },
        notes: 'Tone adjustment',
        created_by_user_id: USER_ID,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      aiAssistantDataExit.gdprReturn!.entities!['ai_assistant:ai_agent_prompt_override'],
    )
    expect(promptOverrideResult.projected.sections).toEqual({
      role: 'Sales helper',
      responseStyle: 'Concise',
    })
    expect(promptOverrideResult.omittedFields).toEqual(['tenant_id'])
    expect(promptOverrideResult.omittedNestedPaths).toEqual([
      'sections.customUnreviewed',
      'sections.mutationPolicy',
    ])

    const runtimeOverrideResult = projectGdprReturnRecord(
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        agent_id: 'sales.assistant',
        provider_id: 'openai',
        model_id: 'gpt-4o-mini',
        base_url: 'https://user:pass@relay.example.invalid/v1?key=OMIT_BASE_URL',
        allowed_override_providers: ['openai', 'anthropic'],
        allowed_override_models_by_provider: { openai: ['gpt-4o-mini'] },
        updated_by_user_id: USER_ID,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-02T00:00:00.000Z',
        deleted_at: null,
        loop_disabled: false,
        loop_max_steps: 6,
        loop_max_tool_calls: 10,
        loop_max_wall_clock_ms: 30000,
        loop_max_tokens: 8000,
        loop_stop_when_json: [{ kind: 'stepCount', count: 6 }],
        loop_active_tools_json: ['customers.search'],
        input_moderation: true,
      },
      aiAssistantDataExit.gdprReturn!.entities!['ai_assistant:ai_agent_runtime_override'],
    )
    expect(runtimeOverrideResult.projected).toEqual({
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
      organization_id: ORG_ID,
      agent_id: 'sales.assistant',
      provider_id: 'openai',
      model_id: 'gpt-4o-mini',
      allowed_override_providers: ['openai', 'anthropic'],
      updated_by_user_id: USER_ID,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-02T00:00:00.000Z',
      deleted_at: null,
      loop_disabled: false,
      loop_max_steps: 6,
      loop_max_tool_calls: 10,
      loop_max_wall_clock_ms: 30000,
      loop_max_tokens: 8000,
      loop_active_tools_json: ['customers.search'],
      input_moderation: true,
    })
    expect(runtimeOverrideResult.omittedFields).toEqual([
      'allowed_override_models_by_provider',
      'base_url',
      'loop_stop_when_json',
      'tenant_id',
    ])
    expect(JSON.stringify(runtimeOverrideResult.projected)).not.toContain('OMIT_BASE_URL')

    const runResult = projectGdprReturnRecord(
      {
        id: RUN_ID,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        user_id: USER_ID,
        api_key_id: API_KEY_ID,
        agent_id: 'sales.assistant',
        module_id: 'sales',
        agent_version: '1.0.0',
        agent_definition_hash: 'sha256:abc123',
        prompt_override_id: null,
        prompt_override_version: null,
        execution_mode: 'chat',
        channel: 'chat',
        conversation_id: 'conv-fixture-001',
        turn_id: TURN_ID,
        correlation_id: 'corr-run-1',
        provider_id: 'openai',
        model_id: 'gpt-4o-mini',
        base_url_host: 'api.openai.com',
        model_params: {
          maxSteps: 6,
          toolChoice: { type: 'tool', toolName: 'OMIT_TOOL_CHOICE' },
          budget: { maxToolCalls: 10, maxWallClockMs: 30000, maxTokens: 8000, hiddenCap: 99 },
          activeTools: ['customers.search'],
          stopWhen: ['stepCount'],
          allowRuntimeOverride: true,
          modelSource: 'default',
          'gen_ai.request.temperature': 0.2,
        },
        effective_mutation_policy: 'confirm-required',
        tool_names: ['customers.search'],
        status: 'failed',
        stop_reason: 'error',
        finish_reason: 'error',
        input_tokens: 120,
        output_tokens: 45,
        cached_input_tokens: 10,
        reasoning_tokens: 0,
        step_count: 1,
        tool_call_count: 1,
        duration_ms: 420,
        started_at: '2026-12-10T10:00:00.000Z',
        completed_at: '2026-12-10T10:00:01.000Z',
        input_text: 'Find customer Acme',
        output_text: null,
        content_truncated: false,
        system_prompt_hash: 'sha256:def456',
        system_prompt: 'OMIT_INTERNAL_SYSTEM_PROMPT',
        citations: [{ title: 'OMIT_CITATION', url: 'https://example.invalid' }],
        error_code: 'provider_timeout',
        error_message: 'OMIT_PROVIDER_ERROR_TEXT',
        capture_level: 'full',
        created_at: '2026-12-10T10:00:01.000Z',
        updated_at: '2026-12-10T10:00:01.000Z',
        deleted_at: null,
      },
      aiAssistantDataExit.gdprReturn!.entities!['ai_assistant:ai_agent_run'],
    )
    expect(runResult.projected.model_params).toEqual({
      maxSteps: 6,
      budget: { maxToolCalls: 10, maxWallClockMs: 30000, maxTokens: 8000 },
      activeTools: ['customers.search'],
      stopWhen: ['stepCount'],
      allowRuntimeOverride: true,
      modelSource: 'default',
    })
    expect(runResult.omittedFields).toEqual([
      'citations',
      'correlation_id',
      'error_message',
      'system_prompt',
      'tenant_id',
    ])
    expect(runResult.omittedNestedPaths).toEqual([
      'model_params.budget.hiddenCap',
      'model_params.gen_ai.request.temperature',
      'model_params.toolChoice.toolName',
      'model_params.toolChoice.type',
    ])
    expect(JSON.stringify(runResult.projected)).not.toContain('OMIT_')

    const toolCallResult = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        run_id: RUN_ID,
        step_index: 0,
        call_index: 0,
        tool_call_id: 'call_1',
        tool_name: 'customers.search',
        is_mutation: false,
        pending_action_id: null,
        arg_keys: ['query'],
        args: { query: 'OMIT_TOOL_ARGS' },
        result: { rows: [{ email: 'OMIT_TOOL_RESULT' }] },
        args_truncated: false,
        result_truncated: false,
        result_bytes: 128,
        error_code: 'tool_failed',
        error_message: 'OMIT_TOOL_ERROR_MESSAGE',
        duration_ms: 85,
        created_at: '2026-12-10T10:00:00.500Z',
        updated_at: '2026-12-10T10:00:00.500Z',
      },
      aiAssistantDataExit.gdprReturn!.entities!['ai_assistant:ai_agent_run_tool_call'],
    )
    expect(toolCallResult.omittedFields).toEqual(['args', 'error_message', 'result', 'tenant_id'])
    expect(toolCallResult.projected.arg_keys).toEqual(['query'])
    expect(toolCallResult.projected.error_code).toBe('tool_failed')
    expect(JSON.stringify(toolCallResult.projected)).not.toContain('OMIT_')

    const moderationResult = projectGdprReturnRecord(
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        agent_id: 'sales.assistant',
        user_id: USER_ID,
        provider_id: 'openai',
        model_id: 'omni-moderation-latest',
        categories: { 'hate/threatening': { flagged: true, score: 0.91 } },
        created_at: '2026-12-10T10:00:00.000Z',
      },
      aiAssistantDataExit.gdprReturn!.entities!['ai_assistant:ai_moderation_flag'],
    )
    expect(moderationResult.omittedFields).toEqual(['categories', 'tenant_id'])

    const usageEventResult = projectGdprReturnRecord(
      {
        id: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        user_id: USER_ID,
        agent_id: 'sales.assistant',
        module_id: 'sales',
        session_id: SESSION_ID,
        turn_id: TURN_ID,
        step_index: 0,
        provider_id: 'openai',
        model_id: 'gpt-4o-mini',
        input_tokens: 100,
        output_tokens: 50,
        cached_input_tokens: 20,
        reasoning_tokens: null,
        finish_reason: 'stop',
        loop_abort_reason: null,
        created_at: '2026-12-10T10:00:00.000Z',
        updated_at: '2026-12-10T10:00:00.000Z',
      },
      aiAssistantDataExit.gdprReturn!.entities!['ai_assistant:ai_token_usage_event'],
    )
    expect(usageEventResult.omittedFields).toEqual(['tenant_id'])
    expect(usageEventResult.projected.input_tokens).toBe(100)
    expect(usageEventResult.projected.output_tokens).toBe(50)

    // Fail-closed check: plain objects placed in primitive-array allowFields columns are omitted.
    const unexpectedObjectInArrayCol = projectGdprReturnRecord(
      {
        id: 'ffffffff-ffff-4fff-8fff-fffffffffff2',
        organization_id: ORG_ID,
        allowed_providers: { unexpected: 'OMIT_OBJECT_IN_ARRAY_COL' },
        updated_by_user_id: USER_ID,
        created_at: '2026-12-10T10:00:00.000Z',
        updated_at: '2026-12-10T10:00:00.000Z',
        deleted_at: null,
      },
      aiAssistantDataExit.gdprReturn!.entities!['ai_assistant:ai_tenant_model_allowlist'],
    )
    expect(unexpectedObjectInArrayCol.omittedFields).toEqual(['allowed_providers'])
    expect(JSON.stringify(unexpectedObjectInArrayCol.projected)).not.toContain('OMIT_OBJECT_IN_ARRAY_COL')

    const mcpPolicyResult = projectGdprReturnRecord(
      {
        id: '11111111-2222-4333-8444-555555555555',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        tool_name: 'staff.start_timer',
        mutation_mode: 'direct',
        updated_by_user_id: USER_ID,
        created_at: '2026-12-23T10:00:00.000Z',
        updated_at: '2026-12-23T10:05:00.000Z',
        deleted_at: null,
      },
      aiAssistantDataExit.gdprReturn!.entities!['ai_assistant:ai_mcp_tool_policy'],
    )
    expect(mcpPolicyResult.projected).toEqual({
      id: '11111111-2222-4333-8444-555555555555',
      organization_id: ORG_ID,
      tool_name: 'staff.start_timer',
      mutation_mode: 'direct',
      updated_by_user_id: USER_ID,
      created_at: '2026-12-23T10:00:00.000Z',
      updated_at: '2026-12-23T10:05:00.000Z',
      deleted_at: null,
    })
    expect(mcpPolicyResult.omittedFields).toEqual(['tenant_id'])
  })
})
