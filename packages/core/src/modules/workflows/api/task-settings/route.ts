/**
 * Tenant task-permission settings (spec §6.4, design §6).
 *
 * - GET  /api/workflows/task-settings — read the opt-out
 * - PUT  /api/workflows/task-settings — write it
 *
 * A new route, which BACKWARD_COMPATIBILITY.md §7 allows freely, and the bridge
 * that discharges the deprecation protocol's "keep the old behaviour alongside
 * the new one for at least one minor version" for the §6.4 visibility change.
 *
 * Shape copied field-for-field from `entities/api/entity-settings.ts` with one
 * deliberate inversion: the read defaults to `true` (the NEW, narrower model)
 * on failure rather than to the permissive value. See
 * `lib/task-permission-settings.ts`.
 *
 * `tenantId` always comes from the authenticated context and never from the
 * request body — a settings write that accepted a tenant id would be a
 * cross-tenant write primitive.
 */

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  readWorkflowSettings,
  reportSettingsUnavailable,
  settingsUnavailable,
  validateWorkflowSettingsScope,
  writeWorkflowSettings,
} from '../../lib/settings-write'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { workflowRouteAuth, type WorkflowRouteAuth } from '../../lib/route-context'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { parseBooleanFromUnknown } from '@open-mercato/shared/lib/boolean'
import {
  TASK_PERMISSIONS_BUSINESS_CONTEXT_DEFAULT,
  TASK_PERMISSIONS_BUSINESS_CONTEXT_KEY,
} from '../../lib/task-permission-settings'
import { workflowsTag, workflowErrorSchema } from '../openapi'

export const metadata = {
  // Reading the tenant's task-permission posture is administration, not one's
  // own work — the predicate reads the setting server-side for everyone else.
  GET: { requireAuth: true, requireFeatures: ['workflows.tasks.view_all'] },
  // Writing it is an administrative mutation that is not a reassignment.
  PUT: { requireAuth: true, requireFeatures: ['workflows.tasks.manage'] },
}

const settingsResponseSchema = z.object({
  updatedAt: z.string().optional(),
  taskPermissionsBusinessContext: z.boolean(),
})

const putBodySchema = z.object({
  taskPermissionsBusinessContext: z.boolean(),
})

const putResponseSchema = settingsResponseSchema.extend({ ok: z.boolean() })

async function resolveTaskSettingsContext(request: Request, context?: WorkflowRouteAuth) {
  const auth = await workflowRouteAuth(request, context)
  const authTenantId = typeof auth?.tenantId === 'string' ? auth.tenantId.trim() : ''
  if (!auth?.sub || !authTenantId) {
    return { response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  }

  const container = await createRequestContainer().catch(reportSettingsUnavailable)
  if (!container) {
    return { response: await settingsUnavailable() }
  }

  let organizationScope
  try {
    organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request })
  } catch (error) {
    reportSettingsUnavailable(error)
    return { response: await settingsUnavailable() }
  }

  const validated = await validateWorkflowSettingsScope(request, authTenantId, organizationScope)
  if ('response' in validated) return { response: validated.response }

  return {
    auth,
    container,
    tenantId: validated.tenantId,
    organizationId: validated.organizationId,
    organizationScope: validated.organizationScope,
  }
}

export async function GET(request: Request, context?: WorkflowRouteAuth) {
  const resolved = await resolveTaskSettingsContext(request, context)
  if ('response' in resolved) return resolved.response

  const { value, updatedAt } = await readWorkflowSettings(
    resolved.container,
    resolved.tenantId,
    TASK_PERMISSIONS_BUSINESS_CONTEXT_KEY,
  )
  return NextResponse.json({
    taskPermissionsBusinessContext: parseBooleanFromUnknown(value) ?? TASK_PERMISSIONS_BUSINESS_CONTEXT_DEFAULT,
    updatedAt,
  })
}

export async function PUT(request: Request, context?: WorkflowRouteAuth) {
  const resolved = await resolveTaskSettingsContext(request, context)
  if ('response' in resolved) return resolved.response

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const parsed = putBodySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Validation failed', details: parsed.error.flatten() },
      { status: 400 },
    )
  }

  return writeWorkflowSettings(
    resolved.container,
    request,
    {
      sub: resolved.auth.sub,
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
      organizationScope: resolved.organizationScope,
    },
    metadata.PUT.requireFeatures,
    TASK_PERMISSIONS_BUSINESS_CONTEXT_KEY,
    parsed.data,
    input => {
      const checked = putBodySchema.safeParse(input)
      if (!checked.success) throw new CrudHttpError(400, { error: 'Invalid task permission settings' })
      return checked.data.taskPermissionsBusinessContext
    },
    (value, version) => ({ ...version, ok: true, taskPermissionsBusinessContext: value }),
  )
}

export const openApi: OpenApiRouteDoc = {
  tag: workflowsTag,
  summary: 'Tenant task-permission settings',
  methods: {
    GET: {
      summary: 'Get tenant task-permission settings',
      description:
        'Returns whether the business-context task-permission model (spec §6.4) is enabled for the tenant. Defaults to true.',
      responses: [
        { status: 200, description: 'Current settings', schema: settingsResponseSchema },
        { status: 401, description: 'Missing authentication', schema: workflowErrorSchema },
        { status: 403, description: 'Forbidden or empty organization scope', schema: workflowErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: workflowErrorSchema },
        { status: 503, description: 'Settings storage unavailable', schema: workflowErrorSchema },
      ],
    },
    PUT: {
      summary: 'Update tenant task-permission settings',
      description:
        'Sets the tenant-scoped opt-out. Setting it to false restores the pre-6.4 READ filter on the task list, task detail and work inbox; it never affects claiming, completing, tenant/organization scoping or the portal task routes.',
      requestBody: { schema: putBodySchema },
      responses: [
        { status: 200, description: 'Updated settings', schema: putResponseSchema },
        { status: 400, description: 'Invalid payload', schema: workflowErrorSchema },
        { status: 409, description: 'The settings were changed since they were loaded', schema: workflowErrorSchema },
        { status: 401, description: 'Missing authentication', schema: workflowErrorSchema },
        { status: 403, description: 'Management access to all organizations is required', schema: workflowErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: workflowErrorSchema },
        { status: 503, description: 'Settings storage unavailable', schema: workflowErrorSchema },
      ],
    },
  },
}
