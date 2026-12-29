import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'ai_assistant:retention-prune',
      name: 'AI assistant operational retention prune',
      description:
        'Prunes soft-deleted AI chat conversations (with participants and messages), standalone soft-deleted messages, terminal pending actions, and expired moderation flags on an installation-wide daily schedule.',
      tables: [
        'ai_chat_conversations',
        'ai_chat_conversation_participants',
        'ai_chat_messages',
        'ai_pending_actions',
        'ai_moderation_flags',
      ],
      envVars: [
        'OM_AI_ASSISTANT_AI_CHAT_CONVERSATIONS_RETENTION_DAYS',
        'OM_AI_ASSISTANT_AI_CHAT_MESSAGES_RETENTION_DAYS',
        'OM_AI_ASSISTANT_AI_PENDING_ACTIONS_RETENTION_DAYS',
        'OM_AI_ASSISTANT_AI_MODERATION_FLAGS_RETENTION_DAYS',
      ],
    },
  ],
  dataClasses: [
    {
      id: 'ai_assistant.conversations',
      labelKey: 'ai_assistant.privacy.retention.conversations',
      retentionMinDays: 1,
      retentionRecommendedDays: 90,
      retentionPolicy: { mode: 'configurable' },
      subjectKinds: ['auth:user', 'customers:person'],
      identifierKinds: ['user_id', 'person_id'],
      tables: [
        'ai_chat_conversations',
        'ai_chat_messages',
        'ai_chat_conversation_participants',
        'ai_pending_actions',
        'ai_token_usage_events',
        'ai_moderation_flags',
        'ai_agent_runs',
        'ai_agent_run_steps',
        'ai_agent_run_tool_calls',
      ],
      handler: 'aiAssistantPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase', 'retention'],
      retentionSetting: 'ai_assistant.retention.conversationDays',
    },
  ],
  exemptTables: {
    ai_agent_mutation_policy_overrides: {
      reason: 'Tenant-scoped agent mutation policy configuration; created_by_user_id is a staff audit reference.',
    },
    ai_agent_prompt_overrides: {
      reason: 'Versioned tenant prompt override configuration; created_by_user_id is a staff audit reference.',
    },
    ai_agent_runtime_overrides: {
      reason: 'Per-tenant model/provider/loop runtime configuration; updated_by_user_id is a staff audit reference.',
    },
    ai_mcp_tool_policies: {
      reason: 'Tenant/organization MCP tool write-mode configuration; updated_by_user_id is a staff audit reference.',
    },
    ai_tenant_model_allowlists: {
      reason: 'Tenant-level provider/model allowlist configuration; no personal data.',
    },
    ai_token_usage_daily: {
      reason: 'Aggregated daily token-usage rollups per tenant/agent/model; no user or personal identifiers.',
    },
  },
}

export default privacy
