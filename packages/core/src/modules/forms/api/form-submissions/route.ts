/**
 * Runtime API — POST /api/form-submissions
 *
 * Starts a new submission for the active version of a form. Customer auth is
 * required, and the subject must be the caller's own `customer` subject
 * (`lib/portal-subject-policy.ts`); any other pair is refused with 403 before
 * anything is persisted. The starter is auto-assigned the form version's
 * `x-om-default-actor-role` (or first declared role) — admin assignment of
 * additional actors is the admin route.
 */

import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getCustomerAuthFromRequest } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { executeSubmissionCommand, submissionContext } from '../../lib/submission-commands'
import type { DistributionService } from '../../services/distribution-service'
import type { SubmissionService } from '../../services/submission-service'
import {
  resolvePrefillSeed,
  type PrefillResolver,
} from '../../services/prefill-resolver'
import { submissionStartInputSchema } from '../../data/validators'
import { isPortalSubjectAllowed } from '../../lib/portal-subject-policy'
import {
  mapDistributionError,
  portalSubjectForbiddenResponse,
  readJsonBody,
  serializeActor,
  serializeRevision,
  serializeSubmission,
} from '../runtime-helpers'

export const metadata = {
  POST: { requireAuth: false },
}

export async function POST(req: NextRequest) {
  const auth = await getCustomerAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
  }

  let raw: unknown
  try {
    raw = await readJsonBody(req)
  } catch (error) {
    return mapDistributionError(error)
  }
  const parsed = submissionStartInputSchema.safeParse(raw)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'VALIDATION_FAILED', details: parsed.error.flatten() },
      { status: 422 },
    )
  }
  if (
    !isPortalSubjectAllowed(auth.sub, {
      subjectType: parsed.data.subject_type,
      subjectId: parsed.data.subject_id,
    })
  ) {
    return portalSubjectForbiddenResponse()
  }

  const container = await createRequestContainer()
  const service = container.resolve('formsSubmissionService') as SubmissionService
  const distributionService = container.resolve('formsDistributionService') as DistributionService
  const prefillResolver = container.resolve('formsPrefillResolver') as PrefillResolver

  try {
    const requestedDistributionId = parsed.data.distribution_id ?? parsed.data.distributionId ?? null
    const distribution = await distributionService.resolvePortalStartDistribution({
      formKey: parsed.data.form_key,
      organizationId: auth.orgId,
      tenantId: auth.tenantId,
      subjectType: parsed.data.subject_type,
      subjectId: parsed.data.subject_id,
      distributionId: requestedDistributionId,
      slug: parsed.data.slug ?? null,
    })

    // Resolve prefill values (W8 / FD-1) for fields declaring `x-om-prefill`.
    // No declarations ⇒ no resolver call. Seeds are role-filtered + AJV-validated
    // inside `start`; resolution failures are non-fatal (submission opens empty).
    let prefill: Record<string, unknown> | null = null
    try {
      const { compiled } = distribution?.pinnedVersionId
        ? await service.getPinnedFormVersionByKey({
            organizationId: auth.orgId,
            tenantId: auth.tenantId,
            formKey: parsed.data.form_key,
            pinnedVersionId: distribution.pinnedVersionId,
          })
        : await service.getActiveFormVersionByKey({
            organizationId: auth.orgId,
            tenantId: auth.tenantId,
            formKey: parsed.data.form_key,
          })
      const seed = await resolvePrefillSeed({
        compiled,
        resolver: prefillResolver,
        principal: {
          sub: auth.sub,
          tenantId: auth.tenantId,
          organizationId: auth.orgId,
          email: auth.email,
          displayName: auth.displayName,
          customerEntityId: auth.customerEntityId ?? null,
          personEntityId: auth.personEntityId ?? null,
        },
      })
      if (Object.keys(seed).length > 0) prefill = seed
    } catch {
      // Prefill is best-effort — fall through to start with no seed.
      prefill = null
    }

    const scope = { tenantId: auth.tenantId, organizationId: auth.orgId }
    const ctx = submissionContext(container, req, { ...scope, source: 'customer', principal: auth.sub })
    const view = await executeSubmissionCommand(ctx, 'start', {
      ...scope,
      formKey: parsed.data.form_key,
      subjectType: parsed.data.subject_type,
      subjectId: parsed.data.subject_id,
      startedBy: auth.sub,
      ...(distribution?.pinnedVersionId ? { pinnedVersionId: distribution.pinnedVersionId } : {}),
      ...(distribution ? { distributionId: distribution.id } : {}),
      prefill,
    })
    return NextResponse.json(
      {
        submission: serializeSubmission(view.submission),
        revision: serializeRevision(view.revision),
        decoded_data: view.decodedData,
        actors: view.actors.map(serializeActor),
      },
      { status: 201 },
    )
  } catch (error) {
    return mapDistributionError(error)
  }
}

const errorSchema = z.object({
  error: z.string(),
  message: z.string().optional(),
  details: z.unknown().optional(),
})

const submissionResponseSchema = z.object({
  submission: z.record(z.string(), z.unknown()),
  revision: z.record(z.string(), z.unknown()),
  decoded_data: z.record(z.string(), z.unknown()),
  actors: z.array(z.record(z.string(), z.unknown())),
})

const postMethodDoc: OpenApiMethodDoc = {
  summary: 'Start a new form submission',
  description: 'Starts a submission for the active version of a form, auto-assigning the starter to the default actor role.',
  tags: ['Forms Runtime'],
  requestBody: { schema: submissionStartInputSchema },
  responses: [{ status: 201, description: 'Submission started', schema: submissionResponseSchema }],
  errors: [
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'SUBJECT_FORBIDDEN: subject is not the caller\'s own customer subject', schema: errorSchema },
    { status: 404, description: 'Form or distribution not found', schema: errorSchema },
    { status: 409, description: 'ALREADY_SUBMITTED: customer already submitted a response when multiple submissions are disallowed', schema: errorSchema },
    { status: 410, description: 'GONE: sign-in distribution is closed, paused, not yet open, or response limit reached', schema: errorSchema },
    { status: 422, description: 'Validation or form-state error', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Form submission lifecycle',
  methods: { POST: postMethodDoc },
}
