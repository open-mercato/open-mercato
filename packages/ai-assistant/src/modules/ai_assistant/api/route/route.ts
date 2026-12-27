import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportAiAssistantError } from '../../lib/report-ai-assistant-error'
import { checkAiChatRateLimit } from '../../lib/rate-limit'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { NextResponse, type NextRequest } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { generateObject } from '../../lib/ai-sdk'
import { z } from 'zod'
import { getAiRequestAuth, getAiRequestContainer } from '../request-scope'
import { AiTenantModelAllowlistRepository } from '../../data/repositories/AiTenantModelAllowlistRepository'
import { joinProviderModel } from '@open-mercato/shared/lib/ai/model-id'
import {
  resolveChatConfig,
} from '../../lib/chat-config'
import { createModelFactory, AiModelFactoryError } from '../../lib/model-factory'

const logger = createLogger('ai_assistant')

export const openApi: OpenApiRouteDoc = {
  tag: 'AI Assistant',
  summary: 'AI query routing',
  methods: {
    POST: { summary: 'Route user query to appropriate AI handler' },
  },
}

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['ai_assistant.view'] },
}

const RouteResultSchema = z.object({
  intent: z.enum(['tool', 'general_chat']),
  toolName: z.string().optional(),
  confidence: z.number().min(0).max(1),
  reasoning: z.string(),
})

export async function POST(req: NextRequest) {
  const auth = await getAiRequestAuth(req)

  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const parsed = z.object({
      query: z.string().trim().min(1).max(16_384),
      availableTools: z.array(z.object({ name: z.string().min(1).max(256), description: z.string().max(4096) })).max(250),
    }).safeParse(await req.json().catch(() => null))
    if (!parsed.success) {
      const { t } = await resolveTranslations()
      return NextResponse.json({ error: t('ai_assistant.errors.invalidRoutingRequest') }, { status: 400 })
    }
    const { query, availableTools } = parsed.data
    const container = await getAiRequestContainer(req)
    const limited = await checkAiChatRateLimit({ req, container, userId: auth.sub, tenantId: auth.tenantId })
    if (limited) return limited
    const config = await resolveChatConfig(container)
    const tenantAllowlist = auth.tenantId
      ? await new AiTenantModelAllowlistRepository(container.resolve('em')).getSnapshot({ tenantId: auth.tenantId, organizationId: auth.orgId })
      : null
    {
      let factoryResolution
      try {
        factoryResolution = createModelFactory(container).resolveModel({
          callerOverride: config?.model,
          providerOverride: config?.providerId,
          tenantAllowlist,
        })
      } catch (error) {
        if (error instanceof AiModelFactoryError && error.code === 'no_provider_configured') {
          return NextResponse.json(
            {
              error:
                'No AI provider configured. Please set an API key for one of the registered providers (Anthropic, OpenAI, Google, DeepInfra, Groq, …).',
            },
            { status: 503 },
          )
        }
        throw error
      }

      logger.debug('Using provider', { providerId: factoryResolution.providerId })

      const modelWithProvider = joinProviderModel(factoryResolution.providerId, factoryResolution.modelId)
      logger.debug('Calling generateObject', { model: modelWithProvider })

      const result = await generateObject({
        model: factoryResolution.model as Parameters<typeof generateObject>[0]['model'],
        schema: RouteResultSchema,
        prompt: `You are a routing assistant. Given a user query, determine if they want to use a specific tool or have a general conversation.

Available tools:
${availableTools.map((t) => `- ${t.name}: ${t.description}`).join('\n')}

User query: "${query}"

Respond with:
- intent: "tool" if user wants to perform an action with a specific tool, "general_chat" otherwise
- toolName: the exact tool name if intent is "tool"
- confidence: 0-1 how confident you are
- reasoning: brief explanation`,
      })

      logger.debug('Routing result', { resultKeys: Object.keys(result.object ?? {}).join(',') })
      return NextResponse.json(result.object)
    }

  } catch (error) {
    reportAiAssistantError(error, 'ai_assistant.route_post_failed')
    logger.error('AI Route — Error routing query', { err: error })
    return NextResponse.json(
      { error: 'Routing request failed' },
      { status: 500 }
    )
  }
}
