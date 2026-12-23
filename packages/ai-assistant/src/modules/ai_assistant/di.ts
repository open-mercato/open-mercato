import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import type { AiModelFactoryService } from '@open-mercato/shared/lib/ai/model-factory'
import { registerDefaultCoreAccessLogResourceKinds } from '@open-mercato/shared/lib/db/accessLogCoreKinds'
import { asFunction, asValue } from 'awilix'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { toolRegistry } from './lib/tool-registry'
import { createModelFactory } from './lib/model-factory'
import { createModerationService } from './lib/moderation'
import { createDecisionModelService } from './lib/decision-model-service'
import { AI_AGENT_OBJECT_RUNNER } from '@open-mercato/shared/lib/ai/agent-object-runner'
import { createAgentObjectRunnerAdapter } from './lib/agent-object-runner-adapter'
import { createOpenCodeClient } from './lib/opencode-client'
import { createAgentRunReader } from './lib/agent-run-reader'
import { createAiChatAttachmentReferencesService } from './lib/chat-attachment-references'
import { MCP_AUDIT_RESOURCE_KIND, MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND } from './lib/mcp-audit'
import { createAiAssistantPrivacyHandler, type AttachmentDeleter } from './lib/privacy'

export function register(container: AwilixContainer): void {
  registerDefaultCoreAccessLogResourceKinds([
    MCP_AUDIT_RESOURCE_KIND,
    MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND,
  ])

  container.register({
    aiModelFactory: asScopedService<AiModelFactoryService>((scope) => createModelFactory(scope)),
    mcpToolRegistry: asValue(toolRegistry),
    // Input pre-moderation service (OpenAI /v1/moderations). Singleton +
    // overridable by downstream apps via the module overrides DI seam.
    moderationService: asFunction(() => createModerationService()).scoped(),
    // Decision model port (typed answers with probabilities). Singleton that
    // owns the only decision model registry; consumers resolve it soft-optionally.
    decisionModelService: asFunction(() => createDecisionModelService()).scoped(),
    [AI_AGENT_OBJECT_RUNNER]: asFunction(() => createAgentObjectRunnerAdapter()).scoped(),
    // Injectable OpenCode client so the file-agent runner (and tests, via a
    // fake client) resolve it from DI instead of constructing it inline.
    // Production wiring uses the env-configured factory.
    openCodeClient: asFunction(() => createOpenCodeClient()).scoped(),
    aiAgentRunReader: asScopedService((scope) =>
      createAgentRunReader(() => scope.resolve<EntityManager>('em')),
    ),
    aiChatAttachmentReferences: asScopedService((scope) =>
      createAiChatAttachmentReferencesService(() => scope.resolve<EntityManager>('em')),
    ),
    aiAssistantPrivacyHandler: asScopedService((scope) =>
      createAiAssistantPrivacyHandler(
        scope.resolve<EntityManager>('em'),
        scope.resolve<AttachmentDeleter>('attachmentService', { allowUnregistered: true }) ?? null,
      ),
    ),
  })
}

defineProcessDiRegistrar(register)
