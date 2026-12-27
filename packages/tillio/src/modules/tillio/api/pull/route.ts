import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ProgressJob } from '@open-mercato/core/modules/progress/data/entities'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'
import { PHONE_CALL_RESOURCE_KIND } from '@open-mercato/shared/modules/phone_calls/types'
import { TILLIO_PROVIDER_KEY } from '../../integration'
import {
  resolvePullContext,
  TILLIO_PULL_JOB_TYPE,
  type TillioPullJobPayload,
} from '../../lib/pull-job'
import type { TillioCredentialsService } from '../../lib/operators-store'
import { blockerSection, PULL_BLOCKER_MESSAGES } from '../../lib/pull-readiness'
import { getTillioQueue, TILLIO_PULL_QUEUE } from '../../lib/queue'
import { createTillioLock, tillioPullLockKey } from '../../lib/locking'

const logger = createLogger('tillio').child({ component: 'pull-route' })

const daySchema = z.iso.date()

export const pullBodySchema = z
  .object({
    from: daySchema,
    to: daySchema,
    cursor: z.string().trim().min(1).optional(),
    limit: z.number().int().positive().max(1000).optional(),
  })
  .refine((body) => body.from <= body.to, { message: 'The start day must not be after the end day.' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['phone_calls.manage', 'integrations.manage'] },
  POST: { requireAuth: true, requireFeatures: ['phone_calls.manage', 'integrations.manage'] },
}

export const openApi = {
  GET: {
    tags: ['Tillio'],
    summary: 'Report whether Tillio is ready to pull phone calls',
  },
  POST: {
    tags: ['Tillio'],
    summary: 'Queue a Tillio phone-call pull and return its progress job id',
    responses: [
      { status: 202, description: 'Pull queued; returns { progressJobId }' },
      { status: 400, description: 'Invalid day range' },
      { status: 401, description: 'Unauthorized' },
      { status: 409, description: 'Tillio is not ready to pull (environment or operator blocker, or progress_unavailable when the progress module is disabled)' },
      { status: 429, description: 'A pull is already running for this scope' },
    ],
  },
}

function resolveProgressService(container: Awaited<ReturnType<typeof createRequestContainer>>) {
  return container.resolve<ProgressService | undefined>('progressService', { allowUnregistered: true })
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ ok: false, code: 'unauthorized', message: 'Unauthorized' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) return organizationScopeRequiredResponse()
  const credentialsService = container.resolve('integrationCredentialsService') as TillioCredentialsService
  const em = container.resolve('em') as EntityManager
  const scope: IntegrationScope = { organizationId, tenantId: auth.tenantId }

  const { readiness, environment, operator } = await resolvePullContext(credentialsService, em, scope)

  return NextResponse.json({
    ok: true,
    ...readiness,
    blocker: readiness.blocker ?? (resolveProgressService(container) ? null : 'progress_unavailable'),
    // The dialog states which zone the picked days are read in, and that zone is per
    // environment, so it comes from here rather than from a string baked into the widget.
    timeZone: environment?.timeZone ?? null,
    operatorId: operator?.id ?? null,
    plugin: operator?.plugin ?? null,
  })
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ ok: false, code: 'unauthorized', message: 'Unauthorized' }, { status: 401 })
  }

  const parsedBody = pullBodySchema.safeParse(await readJsonSafe(req))
  if (!parsedBody.success) {
    return NextResponse.json({ ok: false, code: 'invalid_payload', message: 'Invalid pull payload' }, { status: 400 })
  }
  const body = parsedBody.data

  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) return organizationScopeRequiredResponse()
  const credentialsService = container.resolve('integrationCredentialsService') as TillioCredentialsService
  const progressService = resolveProgressService(container)
  const em = container.resolve('em') as EntityManager
  const scope: IntegrationScope = { organizationId, tenantId: auth.tenantId }
  const progressContext = {
    tenantId: auth.tenantId,
    organizationId,
    userId: auth.sub ?? null,
  }

  // Checked here as well as in the worker so an unconfigured provider answers immediately
  // instead of parking a job that can only fail.
  const { readiness } = await resolvePullContext(credentialsService, em, scope)
  if (readiness.blocker || !progressService) {
    const blocker = readiness.blocker ?? 'progress_unavailable'
    const message = blocker === 'progress_unavailable'
      ? (await resolveTranslations()).t('tillio.pull.progressUnavailable')
      : PULL_BLOCKER_MESSAGES[blocker]
    return NextResponse.json(
      {
        ok: false,
        code: blocker,
        section: blockerSection(blocker),
        message,
      },
      { status: 409 },
    )
  }

  const guarded = await runRouteMutationGuards({
    container,
    req,
    auth: {
      userId: auth.sub,
      tenantId: auth.tenantId,
      organizationId,
    },
    input: {
      resourceKind: PHONE_CALL_RESOURCE_KIND,
      operation: 'custom',
      mutationPayload: { providerKey: TILLIO_PROVIDER_KEY, from: body.from, to: body.to },
    },
  })
  if (!guarded.ok) return guarded.response

  // A guard may narrow the window it was shown, so the job runs on what the guard returned
  // rather than on what the caller asked for. The rewrite comes from another module, so it
  // goes back through the same schema before it reaches the queue.
  const guardedBody = pullBodySchema.safeParse({
    ...body,
    ...(typeof guarded.modifiedPayload?.from === 'string' ? { from: guarded.modifiedPayload.from } : {}),
    ...(typeof guarded.modifiedPayload?.to === 'string' ? { to: guarded.modifiedPayload.to } : {}),
  })
  if (!guardedBody.success) {
    return NextResponse.json(
      { ok: false, code: 'invalid_payload', message: 'A guard rewrote the pull range into an invalid one' },
      { status: 400 },
    )
  }
  const range = guardedBody.data

  // The 429 below is a documented contract, so the check and the create happen under a lock
  // rather than merely close together. Two requests arriving at once would otherwise both see
  // no active job and both sweep the provider.
  const withLock = createTillioLock(em, tillioPullLockKey(scope))

  return withLock(async () => {
    const active = await findOneWithDecryption(em, ProgressJob, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      jobType: TILLIO_PULL_JOB_TYPE,
      status: { $in: ['pending', 'running'] },
      parentJobId: null,
    }, { fields: ['id'], disableIdentityMap: true }, scope)
    if (active) {
      return NextResponse.json(
        { ok: false, code: 'pull_already_running', section: 'operator', message: 'A Tillio pull is already running.' },
        { status: 429 },
      )
    }

    const progressJob = await progressService.createJob(
      {
        jobType: TILLIO_PULL_JOB_TYPE,
        name: 'Pull calls from Tillio',
        description: `Pulling Tillio calls from ${range.from} to ${range.to}`,
        cancellable: true,
        meta: {
          resourceKind: PHONE_CALL_RESOURCE_KIND,
          providerKey: TILLIO_PROVIDER_KEY,
          from: range.from,
          to: range.to,
        },
      },
      progressContext,
    )

    const payload: TillioPullJobPayload = {
      progressJobId: progressJob.id,
      scope: { tenantId: scope.tenantId, organizationId: scope.organizationId, userId: auth.sub ?? null },
      from: range.from,
      to: range.to,
      cursor: range.cursor ?? null,
      limit: range.limit ?? null,
    }
    try {
      await getTillioQueue(TILLIO_PULL_QUEUE).enqueue(payload as unknown as Record<string, unknown>)
    } catch (err) {
      // The job row exists but nothing will ever advance it, and the active-job check above
      // would answer 429 to every later pull until the stale sweep clears it. One unreachable
      // queue would lock the tenant out of pulling.
      logger.error('could not enqueue the Tillio pull', { progressJobId: progressJob.id, err })
      await progressService
        .failJob(progressJob.id, { errorMessage: 'The pull could not be handed to the queue.' }, progressContext)
        .catch((failErr: unknown) => {
          logger.error('could not fail the orphaned pull job', { progressJobId: progressJob.id, err: failErr })
        })
      return NextResponse.json(
        { ok: false, code: 'pull_failed', section: 'operator', message: 'Could not queue the Tillio pull.' },
        { status: 500 },
      )
    }

    await guarded.runAfterSuccess()

    return NextResponse.json({ ok: true, progressJobId: progressJob.id }, { status: 202 })
  })
}
