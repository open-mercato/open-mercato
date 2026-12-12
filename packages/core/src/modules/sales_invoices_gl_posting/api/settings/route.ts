import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { settingsUpdateSchema } from '../../data/validators'
import {
  SETTINGS_RESOURCE_KIND,
  assertConfigsEnabled,
  readSettingsSnapshot,
  saveSettings,
  type ModuleConfigCacheInvalidator,
  type SalesInvoiceGlPostingSettings,
} from '../../lib/moduleConfig'
import { resolveScopedRouteContext, routeErrorResponse, type ScopedRouteContext } from '../../lib/routeContext'
import { readJsonBody } from '../../lib/routeRequest'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['sales_invoices_gl_posting.settings.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['sales_invoices_gl_posting.settings.manage'] },
}

const settingsResponseSchema = z.object({
  receivableAccountId: z.uuid().nullable(),
  vatOutputAccountId: z.uuid().nullable(),
  roundingAccountId: z.uuid().nullable(),
  postingEnabled: z.boolean(),
  updatedAt: z.string().nullable(),
})

const SETTINGS_ERRORS = {
  busy: {
    key: 'sales_invoices_gl_posting.errors.settingsBusy',
    fallback: 'The settings are being saved by someone else. Try again.',
  },
  invalid: {
    key: 'sales_invoices_gl_posting.errors.invalidRequest',
    fallback: 'The settings request is invalid.',
  },
  failureCode: 'sales_invoices_gl_posting.settings_route_failed',
}

function tryResolveConfigService(container: ScopedRouteContext['container']): ModuleConfigCacheInvalidator | null {
  try {
    return container.resolve('moduleConfigService') as ModuleConfigCacheInvalidator
  } catch {
    return null
  }
}

function serialize(settings: SalesInvoiceGlPostingSettings) {
  return {
    receivableAccountId: settings.receivableAccountId,
    vatOutputAccountId: settings.vatOutputAccountId,
    roundingAccountId: settings.roundingAccountId,
    postingEnabled: settings.postingEnabled,
    updatedAt: settings.updatedAt ? settings.updatedAt.toISOString() : null,
  }
}

function errorResponse(err: unknown, method: string) {
  return routeErrorResponse(err, `sales_invoices_gl_posting.settings.${method}`, SETTINGS_ERRORS)
}

async function GET(req: Request) {
  try {
    const context = await resolveScopedRouteContext(req)
    assertConfigsEnabled(context.translate)
    const em = context.container.resolve('em') as EntityManager
    const settings = await readSettingsSnapshot(em, context.scope)
    return NextResponse.json(serialize(settings))
  } catch (err) {
    return errorResponse(err, 'GET')
  }
}

async function PUT(req: Request) {
  try {
    const context = await resolveScopedRouteContext(req)
    assertConfigsEnabled(context.translate)
    const body = settingsUpdateSchema.parse(await readJsonBody(req, context.translate))
    const { updatedAt, ...requested } = body
    const guarded = await runRouteMutationGuards({
      container: context.container,
      req,
      auth: {
        userId: context.actorId,
        tenantId: context.scope.tenantId,
        organizationId: context.scope.organizationId,
        organizationScope: context.organizationScope,
      },
      input: {
        resourceKind: SETTINGS_RESOURCE_KIND,
        resourceId: context.scope.organizationId,
        operation: 'update',
        mutationPayload: requested,
      },
    })
    if (!guarded.ok) return guarded.response
    const { updatedAt: _ignored, ...input } = settingsUpdateSchema.parse({
      ...requested,
      ...(guarded.modifiedPayload ?? {}),
      updatedAt,
    })

    const em = context.container.resolve('em') as EntityManager
    const configService = tryResolveConfigService(context.container)
    const saved = await saveSettings(em, context.scope, input, updatedAt, {
      translate: context.translate,
      invalidate: configService
        ? (moduleId, name, scope) => configService.invalidate(moduleId, name, scope)
        : undefined,
    })

    await guarded.runAfterSuccess()

    return NextResponse.json(serialize(saved))
  } catch (err) {
    return errorResponse(err, 'PUT')
  }
}

const getDoc: OpenApiMethodDoc = {
  summary: 'Read the sales invoice GL posting settings of the selected organization',
  tags: ['Sales Invoice GL Posting'],
  responses: [{ status: 200, description: 'Settings of the selected organization', schema: settingsResponseSchema }],
  errors: [
    { status: 403, description: 'Organization outside the caller scope' },
    { status: 422, description: 'No organization selected (ORGANIZATION_REQUIRED)' },
    { status: 503, description: 'The configs module is disabled (SETTINGS_STORAGE_UNAVAILABLE)' },
  ],
}

const putDoc: OpenApiMethodDoc = {
  summary: 'Save the sales invoice GL posting settings of the selected organization',
  tags: ['Sales Invoice GL Posting'],
  requestBody: { schema: settingsUpdateSchema },
  responses: [{ status: 200, description: 'Saved settings', schema: settingsResponseSchema }],
  errors: [
    { status: 400, description: 'Invalid request body' },
    { status: 403, description: 'Organization outside the caller scope' },
    { status: 409, description: 'The settings changed since they were read (optimistic lock conflict)' },
    { status: 422, description: 'No organization selected (ORGANIZATION_REQUIRED) or an account outside the organization (ACCOUNT_OUT_OF_SCOPE)' },
    { status: 503, description: 'The settings lock could not be acquired in time, or the configs module is disabled (SETTINGS_STORAGE_UNAVAILABLE)' },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales Invoice GL Posting',
  summary: 'Sales invoice GL posting settings',
  methods: {
    GET: getDoc,
    PUT: putDoc,
  },
}

export { GET, PUT }
