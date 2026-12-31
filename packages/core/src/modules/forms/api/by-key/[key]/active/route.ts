/**
 * Runtime API — GET /api/forms/by-key/:key/active
 *
 * Returns the active (published) form version for a form key, sliced to the
 * roles the calling customer is permitted to act on. Customer authentication
 * is required.
 *
 * The API exposes the JSON Schema, ui schema, declared roles, declared
 * sections, and the field index sliced by the caller's available roles.
 * It does not return submission data.
 */

import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { getCustomerAuthFromRequest } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { SubmissionService, isSubmissionServiceError } from '../../../../services/submission-service'
import { sliceFormDefinition } from '../../../../lib/form-definition-slicing'

const logger = createLogger('forms').child({ component: 'api/by-key/active' })

export const metadata = {
  GET: { requireAuth: false },
}

export async function GET(
  req: NextRequest,
  context: { params: { key: string } | Promise<{ key: string }> },
) {
  try {
    const auth = await getCustomerAuthFromRequest(req)
    if (!auth) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
    }

    const params = await Promise.resolve(context.params)
    const key = String(params.key)

    const container = await createRequestContainer()
    const service = container.resolve('formsSubmissionService') as SubmissionService
    const { form, formVersion, compiled } = await service.getActiveFormVersionByKey({
      organizationId: auth.orgId,
      tenantId: auth.tenantId,
      formKey: key,
    })

    const callerRoles = resolveCallerRoles(auth.resolvedFeatures, formVersion.schema)

    const fieldIndex: Record<string, unknown> = {}
    for (const [fieldKey, descriptor] of Object.entries(compiled.fieldIndex)) {
      const visible = callerRoles.some((role) =>
        descriptor.visibleTo.includes(role) || descriptor.editableBy.includes(role),
      )
      if (!visible) continue
      fieldIndex[fieldKey] = {
        key: descriptor.key,
        type: descriptor.type,
        sectionKey: descriptor.sectionKey,
        sensitive: descriptor.sensitive,
        editableBy: descriptor.editableBy,
        visibleTo: descriptor.visibleTo,
        required: descriptor.required,
      }
    }
    const slicedDefinition = sliceFormDefinition(
      formVersion.schema,
      formVersion.uiSchema,
      new Set(Object.keys(fieldIndex)),
    )

    return NextResponse.json({
      form: {
        id: form.id,
        key: form.key,
        name: form.name,
        defaultLocale: form.defaultLocale,
        supportedLocales: form.supportedLocales,
      },
      formVersion: {
        id: formVersion.id,
        versionNumber: formVersion.versionNumber,
        schemaHash: compiled.schemaHash,
        registryVersion: compiled.registryVersion,
        roles: Array.isArray(formVersion.roles) ? formVersion.roles : [],
      },
      schema: slicedDefinition.schema,
      uiSchema: slicedDefinition.uiSchema,
      fieldIndex,
      callerRoles,
    })
  } catch (error) {
    return mapError(error)
  }
}

function resolveCallerRoles(features: string[], schema: Record<string, unknown>): string[] {
  if (features.includes('*')) return ['admin']
  const defaultRole = schema['x-om-default-actor-role']
  return typeof defaultRole === 'string' && defaultRole.length > 0 ? [defaultRole] : []
}

async function mapError(error: unknown): Promise<NextResponse> {
  if (isCrudHttpError(error)) {
    return crudHttpErrorResponse(error)
  }
  if (isSubmissionServiceError(error)) {
    return NextResponse.json(
      { error: error.code, message: error.message, details: error.details ?? null },
      { status: error.httpStatus },
    )
  }
<<<<<<< HEAD
  const message = error instanceof Error ? error.message : 'Unknown error'
=======
  if (isFormCompilationError(error)) {
    return NextResponse.json(
      { error: 'INVALID_FORM_SCHEMA', code: error.code, message: error.message },
      { status: 422 },
    )
  }
  logger.error('Failed to load active form version', { err: error })
  try {
    getTelemetryRuntime()?.reportError(error, {
      module: 'forms',
      code: 'forms.active_form_load_failed',
    })
  } catch (telemetryError) {
    logger.warn('Failed to report active form error to telemetry', { err: telemetryError })
  }
  let message = 'Something went wrong. Please try again.'
  try {
    const { translate } = await resolveTranslations()
    message = translate('forms.errors.internal', message)
  } catch (translationError) {
    logger.warn('Failed to resolve translations for active form error', { err: translationError })
    try {
      getTelemetryRuntime()?.reportError(translationError, {
        module: 'forms',
        code: 'forms.active_form_error_translation_failed',
      })
    } catch (telemetryError) {
      logger.warn('Failed to report active form translation error to telemetry', { err: telemetryError })
    }
  }
>>>>>>> 45714a6aca (fix(security): mask unexpected route errors across scheduler, forms, workflows, notifications, eudr, and search (#14582))
  return NextResponse.json({ error: 'INTERNAL_ERROR', message }, { status: 500 })
}

const fieldDescriptorSchema = z.object({
  key: z.string(),
  type: z.string(),
  sectionKey: z.string().nullable(),
  sensitive: z.boolean(),
  editableBy: z.array(z.string()),
  visibleTo: z.array(z.string()),
  required: z.boolean(),
})

const responseSchema = z.object({
  form: z.object({
    id: z.string().uuid(),
    key: z.string(),
    name: z.string(),
    defaultLocale: z.string(),
    supportedLocales: z.array(z.string()),
  }),
  formVersion: z.object({
    id: z.string().uuid(),
    versionNumber: z.number().int(),
    schemaHash: z.string(),
    registryVersion: z.string(),
    roles: z.array(z.string()),
  }),
  schema: z.record(z.string(), z.unknown()),
  uiSchema: z.record(z.string(), z.unknown()),
  fieldIndex: z.record(z.string(), fieldDescriptorSchema),
  callerRoles: z.array(z.string()),
})

const errorSchema = z.object({
  error: z.string(),
  message: z.string().optional(),
  details: z.unknown().optional(),
})

const getMethodDoc: OpenApiMethodDoc = {
  summary: 'Get active form version by key',
  description: 'Returns the published form version matching the supplied key, sliced to the caller\'s available roles.',
  tags: ['Forms Runtime'],
  responses: [{ status: 200, description: 'Active form version', schema: responseSchema }],
  errors: [
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 404, description: 'Form not found', schema: errorSchema },
    { status: 422, description: 'Form is not active or has no published version', schema: errorSchema },
    { status: 500, description: 'Unexpected internal error', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Active form version',
  methods: { GET: getMethodDoc },
}
