import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { FilterQuery } from '@mikro-orm/core'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findAndCountWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { TRUSTED_AUTH_CONTEXT_SYMBOL } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { ElevenLabsAgentBinding } from '../../data/entities'
import { bindingCreateSchema, bindingListQuerySchema, bindingUpdateSchema } from '../../data/validators'
import {
  assertExplicitBodyScopeMatches,
  hasSelectedOrganizationCookie,
  resolveCrudWriteOrganizationScope,
} from '../../lib/authorizedOrgScope'
import { readSnapshotMirror } from '../../lib/mirror'
import { jsonError, resolveElevenLabsRouteContext } from '../../lib/route-context'
import {
  agentMirrorSchema,
  createElevenLabsCrudOpenApi,
  createPagedListResponseSchema,
  defaultOkResponseSchema,
  elevenLabsErrors,
} from '../openapi'

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['elevenlabs.view'] },
  POST: { requireAuth: true, requireFeatures: ['elevenlabs.bindings.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['elevenlabs.bindings.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['elevenlabs.bindings.manage'] },
}

export const metadata = routeMetadata

const rawBodySchema = z.object({}).loose()
type CrudInput = Record<string, unknown>

const crud = makeCrudRoute<CrudInput, CrudInput, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: ElevenLabsAgentBinding,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  events: {
    module: 'elevenlabs',
    entity: 'binding',
    persistent: true,
  },
  actions: {
    create: {
      commandId: 'elevenlabs.binding.create',
      schema: rawBodySchema,
      mapInput: async ({ parsed, raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const { tenantId, organizationId } = await resolveCrudWriteOrganizationScope(ctx, translate, raw)
        return {
          ...parsed,
          tenantId,
          organizationId,
        }
      },
      response: ({ result }) => ({ id: String(result.bindingId) }),
      status: 201,
    },
    update: {
      commandId: 'elevenlabs.binding.update',
      schema: rawBodySchema,
      mapInput: async ({ parsed, raw, ctx }) => {
        const { translate } = await resolveTranslations()
        await resolveCrudWriteOrganizationScope(ctx, translate, raw)
        return parsed
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'elevenlabs.binding.delete',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const rawRecord = raw as Record<string, unknown> | undefined
        const resolved = await resolveCrudWriteOrganizationScope(ctx, translate, rawRecord?.body)
        assertExplicitBodyScopeMatches(rawRecord?.query, resolved, translate)
        return {
          id: (rawRecord?.query as Record<string, unknown> | undefined)?.id as string | undefined,
        }
      },
      response: () => ({ ok: true }),
    },
  },
})

export type BindingListItem = {
  id: string
  key: string
  name: string
  aoAgentId: string
  remoteAgentId: string
  remoteBranchId: string | null
  remoteAgentName: string | null
  channels: string[]
  allowedTools: string[]
  variableMapping: Record<string, unknown>
  maxDurationSeconds: number
  ringTimeoutSeconds: number
  writeSubjectNote: boolean
  provisionedTools: Record<string, string>
  pendingToolRemovals: string[]
  toolEndpointPath: string
  snapshotVersionId: string | null
  snapshotFetchedAt: string | null
  remoteUpdatedAt: string | null
  isActive: boolean
  createdAt: string
  updatedAt: string
  mirror?: ReturnType<typeof readSnapshotMirror>
}

function toItem(record: ElevenLabsAgentBinding, withMirror: boolean): BindingListItem {
  const mirror = readSnapshotMirror(record.configSnapshot ?? null)
  return {
    id: record.id,
    key: record.key,
    name: record.name,
    aoAgentId: record.aoAgentId,
    remoteAgentId: record.remoteAgentId,
    remoteBranchId: record.remoteBranchId ?? null,
    remoteAgentName: mirror?.name ?? null,
    channels: [...(record.channels ?? [])],
    allowedTools: [...(record.allowedTools ?? [])],
    variableMapping: { ...(record.variableMapping ?? {}) },
    maxDurationSeconds: record.maxDurationSeconds,
    ringTimeoutSeconds: record.ringTimeoutSeconds,
    writeSubjectNote: record.writeSubjectNote !== false,
    provisionedTools: { ...(record.provisionedTools ?? {}) },
    pendingToolRemovals: [...(record.pendingToolRemovals ?? [])],
    toolEndpointPath: `/api/elevenlabs/b/${encodeURIComponent(record.routeKey)}/tools`,
    snapshotVersionId: record.snapshotVersionId ?? null,
    snapshotFetchedAt: record.snapshotFetchedAt ? record.snapshotFetchedAt.toISOString() : null,
    remoteUpdatedAt: record.remoteUpdatedAt ? record.remoteUpdatedAt.toISOString() : null,
    isActive: !!record.isActive,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    ...(withMirror ? { mirror } : {}),
  }
}

export async function GET(req: Request) {
  const gate = await resolveElevenLabsRouteContext(req, { requireIntegrationEnabled: false })
  if (!gate.ok) return gate.response
  const { ctx } = gate
  const url = new URL(req.url)
  const parsed = bindingListQuerySchema.safeParse({
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
    search: url.searchParams.get('search') ?? undefined,
    id: url.searchParams.get('id') ?? undefined,
  })
  if (!parsed.success) {
    return jsonError(400, 'invalid_query', ctx.translate('elevenlabs.errors.invalidQuery', 'Invalid query parameters.'))
  }
  const { page, pageSize, search, id } = parsed.data
  const filter: FilterQuery<ElevenLabsAgentBinding> = {
    tenantId: ctx.scope.tenantId,
    organizationId: ctx.scope.organizationId,
    deletedAt: null,
  }
  if (id) filter.id = id
  if (search) {
    const pattern = `%${escapeLikePattern(search)}%`
    filter.$or = [{ name: { $ilike: pattern } }, { key: { $ilike: pattern } }, { remoteAgentId: { $ilike: pattern } }]
  }
  const [rows, total] = await findAndCountWithDecryption(
    ctx.em,
    ElevenLabsAgentBinding,
    filter,
    { orderBy: { createdAt: 'DESC', id: 'DESC' }, limit: pageSize, offset: (page - 1) * pageSize },
    ctx.scope,
  )
  return NextResponse.json({
    items: rows.map((row) => toItem(row, Boolean(id))),
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  })
}

const TRUSTED_AUTH_KEY = TRUSTED_AUTH_CONTEXT_SYMBOL ?? Symbol.for('open-mercato.auth.trustedContext')

async function forwardWithSelectedOrganization(req: Request, organizationId: string): Promise<Request> {
  if (hasSelectedOrganizationCookie(req)) return req
  const headers = new Headers(req.headers)
  const existingCookie = headers.get('cookie')
  const selectedCookie = `${SELECTED_ORGANIZATION_COOKIE}=${encodeURIComponent(organizationId)}`
  const preservedCookies = existingCookie
    ? existingCookie
        .split(';')
        .map((part) => part.trim())
        .filter((part) => part.length > 0 && !part.startsWith(`${SELECTED_ORGANIZATION_COOKIE}=`))
    : []
  headers.set('cookie', [...preservedCookies, selectedCookie].join('; '))
  const method = req.method.toUpperCase()
  const body = method !== 'GET' && method !== 'HEAD' ? await req.arrayBuffer() : undefined
  const forwarded = new Request(req.url, {
    method: req.method,
    headers,
    ...(body && body.byteLength > 0 ? { body } : {}),
  })
  const trustedCarrier = req as unknown as Record<symbol, unknown>
  if (trustedCarrier[TRUSTED_AUTH_KEY] !== undefined) {
    ;(forwarded as unknown as Record<symbol, unknown>)[TRUSTED_AUTH_KEY] = trustedCarrier[TRUSTED_AUTH_KEY]
  }
  return forwarded
}

async function gated(req: Request, handler: (request: Request) => Promise<Response>): Promise<Response> {
  const gate = await resolveElevenLabsRouteContext(req)
  if (!gate.ok) return gate.response
  const forwarded = await forwardWithSelectedOrganization(req, gate.ctx.scope.organizationId)
  return handler(forwarded)
}

export const POST = (req: Request) => gated(req, crud.POST)
export const PUT = (req: Request) => gated(req, crud.PUT)
export const DELETE = (req: Request) => gated(req, crud.DELETE)

const bindingListItemSchema = z.object({
  id: z.uuid(),
  key: z.string(),
  name: z.string(),
  aoAgentId: z.string(),
  remoteAgentId: z.string(),
  remoteBranchId: z.string().nullable(),
  remoteAgentName: z.string().nullable(),
  channels: z.array(z.string()),
  allowedTools: z.array(z.string()),
  variableMapping: z.record(z.string(), z.unknown()),
  maxDurationSeconds: z.number(),
  ringTimeoutSeconds: z.number(),
  writeSubjectNote: z.boolean().describe('Post a call summary note on the customer person / company timeline when the call is finalized'),
  provisionedTools: z.record(z.string(), z.string()),
  pendingToolRemovals: z.array(z.string()).describe('Remote tool ids whose deletion failed; retried on the next provision or removal'),
  toolEndpointPath: z.string().describe('Path prefix of the binding server-tool endpoint (append /{toolName}); calls also need the tool secret header'),
  snapshotVersionId: z.string().nullable(),
  snapshotFetchedAt: z.string().nullable(),
  remoteUpdatedAt: z.string().nullable(),
  isActive: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  mirror: agentMirrorSchema.nullable().optional(),
})

const crudOpenApi = createElevenLabsCrudOpenApi({
  resourceName: 'ElevenLabsAgentBinding',
  pluralName: 'ElevenLabsAgentBindings',
  querySchema: bindingListQuerySchema,
  listResponseSchema: createPagedListResponseSchema(bindingListItemSchema),
  create: {
    schema: bindingCreateSchema,
    description: 'Connects an ElevenLabs agent: fetches its configuration, validates tools and limits, and stores the binding.',
  },
  update: {
    schema: bindingUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description: 'Updates OM-owned binding settings. Send `x-om-ext-optimistic-lock-expected-updated-at` to detect concurrent edits (409).',
  },
  del: {
    responseSchema: defaultOkResponseSchema,
    description: 'Deletes a binding (by `id` query parameter). Refused with 409 `binding_provisioned` while tools are provisioned or tool deletions are still pending.',
  },
})

export const openApi: OpenApiRouteDoc = {
  ...crudOpenApi,
  methods: Object.fromEntries(
    Object.entries(crudOpenApi.methods).map(([method, doc]) => [
      method,
      method === 'DELETE'
        ? { ...doc, query: z.object({ id: z.uuid() }), errors: elevenLabsErrors }
        : { ...doc, errors: elevenLabsErrors },
    ]),
  ),
}
