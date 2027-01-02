/**
 * Events registry API — returns declared events from module `events.ts` files.
 *
 * Uses the globally registered event configs (populated during bootstrap). Data
 * leaked here (event ids, module ids, entity ids, broadcast flags) is
 * recon-grade and MUST NOT be served to anonymous callers; the route
 * is protected by the standard `[...slug]` dispatcher with `requireAuth: true`.
 * Consumer: `packages/ui/src/backend/inputs/EventSelect.tsx` (workflow triggers,
 * business rules, webhook config).
 */

import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getDeclaredEvents } from '@open-mercato/shared/modules/events'

export const metadata = {
  path: '/events',
  GET: { requireAuth: true, requireFeatures: ['workflows.view'] },
}

const eventsQuerySchema = z.object({
  category: z.enum(['crud', 'lifecycle', 'system', 'custom']).optional(),
  module: z.string().trim().min(1).optional(),
  excludeTriggerExcluded: z.string().optional(),
})

const eventPayloadFieldSchema = z.object({
  path: z.string(),
  type: z.enum(['text', 'number', 'boolean', 'select', 'date', 'object', 'unknown']),
  label: z.string().optional(),
  optional: z.boolean().optional(),
})

const eventPayloadSchemaSchema = z.object({
  fields: z.array(eventPayloadFieldSchema),
})

const eventDefinitionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  category: z.enum(['crud', 'lifecycle', 'system', 'custom']).optional(),
  module: z.string().optional(),
  entity: z.string().optional(),
  excludeFromTriggers: z.boolean().optional(),
  workflowEmittable: z.boolean().optional(),
  clientBroadcast: z.boolean().optional(),
  clientPayloadFields: z.array(z.string()).optional(),
  crossProcessBroadcast: z.boolean().optional(),
  portalBroadcast: z.boolean().optional(),
  portalAudience: z.enum(['recipients', 'organization']).optional(),
  broadcastCoalescing: z.boolean().optional(),
  payloadSchema: eventPayloadSchemaSchema.optional(),
})

const eventsResponseSchema = z.object({
  data: z.array(eventDefinitionSchema),
  total: z.number().int().nonnegative(),
})

export async function GET(req: Request): Promise<Response> {
  const { searchParams } = new URL(req.url)
  const rawQuery = {
    category: searchParams.get('category')?.trim() || undefined,
    module: searchParams.get('module')?.trim() || undefined,
    excludeTriggerExcluded: searchParams.get('excludeTriggerExcluded') ?? undefined,
  }
  const parsed = eventsQuerySchema.safeParse(rawQuery)
  if (!parsed.success) {
    const { translate } = await resolveTranslations()
    return Response.json(
      { error: translate('events.errors.invalidQuery', 'Invalid query parameters'), details: parsed.error.flatten() },
      { status: 400 },
    )
  }

  const { category, module: moduleId } = parsed.data
  const excludeTriggerExcluded = parseBooleanWithDefault(parsed.data.excludeTriggerExcluded, true)

  let filteredEvents = getDeclaredEvents()

  if (excludeTriggerExcluded) {
    filteredEvents = filteredEvents.filter((e) => !e.excludeFromTriggers)
  }
  if (category) {
    filteredEvents = filteredEvents.filter((e) => e.category === category)
  }
  if (moduleId) {
    filteredEvents = filteredEvents.filter((e) => e.module === moduleId)
  }

  return Response.json({
    data: filteredEvents,
    total: filteredEvents.length,
  })
}

export const openApi: OpenApiRouteDoc = {
  summary: 'List declared platform events',
  description: 'Returns all declared platform events from every enabled module. Supports optional category and module filters.',
  methods: {
    GET: {
      summary: 'List declared events',
      description: 'Returns every declared event, including its declared payloadSchema when the module (or the generated CRUD default) provides one. Filters: category, module, excludeTriggerExcluded (default true).',
      query: eventsQuerySchema,
      responses: [{ status: 200, description: 'Declared events', schema: eventsResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid query parameters' },
        { status: 401, description: 'Not authenticated' },
        { status: 403, description: 'Missing required feature permission' },
      ],
    },
  },
}
