import { hasPersistedWorkspace, runOnboardingIdentity, runOnboardingTenant, withOnboardingSlowStepWarning } from '../../../lib/tenant-continuation'
import { after, NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { onboardingVerifySchema } from '@open-mercato/onboarding/modules/onboarding/data/validators'
import { screenOnboardingJurisdiction } from '@open-mercato/onboarding/modules/onboarding/lib/jurisdiction-screening'
import type { OnboardingRequest } from '@open-mercato/onboarding/modules/onboarding/data/entities'
import { OnboardingService } from '@open-mercato/onboarding/modules/onboarding/lib/service'
import { sendWorkspaceReadyEmail } from '@open-mercato/onboarding/modules/onboarding/lib/ready-email'
import {
  redirectToLogin,
  redirectToPreparing,
  redirectWithStatus,
} from '@open-mercato/onboarding/modules/onboarding/lib/verify-redirects'
import { resolveVerifyRedirectBaseUrl } from '@open-mercato/onboarding/modules/onboarding/lib/verify-base-url'
import {
  resolveProvisioningIds,
  runDeferredProvisioning,
} from '@open-mercato/onboarding/modules/onboarding/lib/deferred-provisioning'
import { setupInitialTenant } from '@open-mercato/core/modules/auth/lib/setup-app'
import {
  createConsentLogService,
  type ConsentLogService,
} from '@open-mercato/core/modules/auth/lib/consentLogService'
import { tryResolveOptional } from '@open-mercato/onboarding/modules/onboarding/lib/optionalLegalServices'
import { resolveConsentClientIp } from '@open-mercato/onboarding/modules/onboarding/lib/consentClientIp'
import { runBestEffortProvisioningStep } from '@open-mercato/onboarding/modules/onboarding/lib/provisioning'
import {
  ProvisioningLeaseLostError,
  isProvisioningLeaseActive,
  startProvisioningLeaseHeartbeat,
  type ProvisioningLease,
  ONBOARDING_PROCESSING_LOCK_MS,
} from '@open-mercato/onboarding/modules/onboarding/lib/provisioning-lease'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { runModuleIntegrationPresets } from '@open-mercato/shared/modules/setup'
import { isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('onboarding').child({ component: 'verify' })

export const metadata = {
  path: '/onboarding/onboarding/verify',
  GET: {
    requireAuth: false,
  },
}

const SEED_DEFAULTS_SLOW_AFTER_MS = 15_000

async function runModuleSetupHook(args: {
  moduleId: string
  phase: 'seedDefaults' | 'seedExamples'
  slowAfterMs: number
  run: () => Promise<void>
}) {
  const startedAt = Date.now()
  logger.info('Module hook started', {
    moduleId: args.moduleId,
    phase: args.phase,
    slowAfterMs: args.slowAfterMs,
  })
  try {
    await withOnboardingSlowStepWarning(args.slowAfterMs, args.run, () => {
      logger.warn('Module hook still running', {
        moduleId: args.moduleId,
        phase: args.phase,
        slowAfterMs: args.slowAfterMs,
      })
    })
    logger.info('Module hook completed', {
      moduleId: args.moduleId,
      phase: args.phase,
      durationMs: Math.max(0, Date.now() - startedAt),
    })
  } catch (error) {
    if (isUniqueViolation(error)) {
      // A concurrent verify (or a re-verify after the request was already
      // provisioned) re-runs seedDefaults against rows that exist. seed hooks
      // are not fully idempotent, so the collision is expected and harmless —
      // the workspace already exists. Log at info so real failures stand out.
      logger.info('Module hook skipped (already seeded)', {
        moduleId: args.moduleId,
        phase: args.phase,
        durationMs: Math.max(0, Date.now() - startedAt),
      })
    } else {
      logger.error('Module hook failed', {
        moduleId: args.moduleId,
        phase: args.phase,
        durationMs: Math.max(0, Date.now() - startedAt),
        err: error,
      })
    }
    throw error
  }
}

async function completeProvisionedRequest(request: OnboardingRequest) {
  const ids = resolveProvisioningIds(request)
  if (!ids || isProvisioningLeaseActive(request.processingStartedAt)) return null
  const identityContainer = await createRequestContainer()
  try {
    if (!await hasPersistedWorkspace(identityContainer.resolve('em') as EntityManager, request)) return null
  } finally {
    await identityContainer.dispose()
  }
  return runOnboardingTenant(ids.tenantId, async (container) => {
    const em = container.resolve('em') as EntityManager
    const service = new OnboardingService(em)
    const current = await service.findById(request.id)
    if (!current || current.tokenHash !== request.tokenHash || current.status !== 'processing'
      || current.deletedAt || isProvisioningLeaseActive(current.processingStartedAt) || current.tenantId !== ids.tenantId || current.organizationId !== ids.organizationId) return null
    if (!await service.markCompleted(current, ids)) return null
    after(async () => {
      await runDeferredProvisioning({ requestId: current.id, tenantId: ids.tenantId, organizationId: ids.organizationId })
    })
    return ids
  })
}

export function GET(req: Request) {
  return runOnboardingIdentity(() => handleGet(req))
}

async function handleGet(req: Request) {
  if (parseBooleanToken(process.env.SELF_SERVICE_ONBOARDING_ENABLED ?? '') !== true) {
    return NextResponse.json({ ok: false, error: 'Self-service onboarding is disabled.' }, { status: 404 })
  }
  const url = new URL(req.url)
  const baseUrlResult = resolveVerifyRedirectBaseUrl(req)
  if (!baseUrlResult.ok) {
    if (baseUrlResult.redirectOrigin) {
      return redirectWithStatus(baseUrlResult.redirectOrigin, baseUrlResult.status)
    }
    return NextResponse.json(
      { ok: false, error: baseUrlResult.message },
      { status: baseUrlResult.httpStatus },
    )
  }
  const baseUrl = baseUrlResult.baseUrl
  const token = url.searchParams.get('token') ?? ''
  const parsed = onboardingVerifySchema.safeParse({ token })
  if (!parsed.success) {
    return redirectWithStatus(baseUrl, 'invalid')
  }

  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager)
  const service = new OnboardingService(em)
  const request = await service.findByToken(parsed.data.token)
  if (!request) {
    return redirectWithStatus(baseUrl, 'invalid')
  }
  if (request.expiresAt <= new Date() && request.status !== 'completed') {
    return redirectWithStatus(baseUrl, 'invalid')
  }
  if (request.tenantId && !await hasPersistedWorkspace(em, request)) return redirectWithStatus(baseUrl, 'invalid')
  if (request.status === 'completed' && request.tenantId) {
    if (!request.preparationCompletedAt) {
      return redirectToPreparing(baseUrl, request.tenantId, request.id)
    }
    if (!request.readyEmailSentAt) {
      after(async () => {
        await sendWorkspaceReadyEmail({
          requestId: request.id,
          tenantId: request.tenantId!,
        }).catch((error) => {
          logger.error('Retry ready email failed', {
            requestId: request.id,
            tenantId: request.tenantId,
            organizationId: request.organizationId,
            err: error,
          })
        })
      })
    }
    return redirectToLogin(baseUrl, request.tenantId)
  }
  const processingStartedAt = request.processingStartedAt?.getTime() ?? 0
  const processingFresh = request.status === 'processing' && processingStartedAt > Date.now() - ONBOARDING_PROCESSING_LOCK_MS
  if (processingFresh) {
    const recovered = await completeProvisionedRequest(request)
    if (recovered) return redirectToPreparing(baseUrl, recovered.tenantId, request.id)
    return redirectToPreparing(baseUrl, request.tenantId ?? null, request.id)
  }
  if (request.status === 'processing' && !processingFresh) {
    const recovered = await completeProvisionedRequest(request)
    if (recovered) return redirectToPreparing(baseUrl, recovered.tenantId, request.id)
    await service.resetProcessing(request)
  }
  if (request.status !== 'pending') {
    return redirectWithStatus(baseUrl, 'invalid')
  }
  const screening = await screenOnboardingJurisdiction({
    email: request.email,
    phase: 'verify',
  })
  if (!screening.allowed) {
    return new NextResponse(screening.message, {
      status: screening.status,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        ...screening.headers,
      },
    })
  }
  const claimed = await service.startProcessing(request, new Date())
  if (!claimed) {
    // A concurrent verify request already claimed this token (pending → processing).
    // Re-read on a fresh fork — the request EM's identity map still holds the stale
    // pre-claim copy — and route off the winner's committed state instead of re-running
    // provisioning, which would throw USER_EXISTS and could strand the request (#2742).
    const currentService = new OnboardingService(em.fork())
    const current = await currentService.findById(request.id)
    if (current && (
      current.tokenHash !== request.tokenHash ||
      (current.status === 'pending' && current.expiresAt <= new Date())
    )) return redirectWithStatus(baseUrl, 'invalid')
    if (current?.status === 'completed' && current.tenantId) {
      return current.preparationCompletedAt
        ? redirectToLogin(baseUrl, current.tenantId)
        : redirectToPreparing(baseUrl, current.tenantId, request.id)
    }
    if (current?.status === 'processing') {
      const recovered = await completeProvisionedRequest(current)
      if (recovered) return redirectToPreparing(baseUrl, recovered.tenantId, request.id)
    }
    return redirectToPreparing(baseUrl, current?.tenantId ?? request.tenantId ?? null, request.id)
  }
  // From here on the request row is written only through lease-guarded native updates.
  // Detach it from the request EM so a flush issued by provisioning code sharing that EM
  // (setup hooks resolve services from the request container) cannot write its stale
  // in-memory processing_started_at over a renewed lease and lose the claim.
  em.getUnitOfWork().unsetIdentity(request)
  if (!request.passwordHash) {
    logger.error('Missing password hash for request', { requestId: request.id })
    await service.resetProcessing(request)
    return redirectWithStatus(baseUrl, 'error')
  }

  let tenantId: string | null = null
  let organizationId: string | null = null
  let userId: string | null = null
  let lease: ProvisioningLease | null = null

  try {
    const setupResult = await setupInitialTenant(em, {
      container,
      orgName: request.organizationName,
      includeDerivedUsers: false,
      failIfUserExists: true,
      primaryUserRoles: ['admin'],
      includeSuperadminRole: false,
      primaryUser: {
        email: request.email,
        firstName: request.firstName,
        lastName: request.lastName,
        displayName: `${request.firstName} ${request.lastName}`.trim(),
        hashedPassword: request.passwordHash,
        confirm: true,
      },
      modules: getModules(),
    })

    const resolvedTenantId = String(setupResult.tenantId)
    const resolvedOrganizationId = String(setupResult.organizationId)
    tenantId = resolvedTenantId
    organizationId = resolvedOrganizationId

    const mainUserSnapshot = setupResult.users.find((entry) => entry.user.email === request.email)
    if (!mainUserSnapshot) throw new Error('USER_NOT_CREATED')
    const user = mainUserSnapshot.user
    const resolvedUserId = String(user.id)
    userId = resolvedUserId
    const leaseHeldSince = await service.updateProvisioningIds(request, {
      tenantId: resolvedTenantId,
      organizationId: resolvedOrganizationId,
      userId: resolvedUserId,
    })
    if (!leaseHeldSince) throw new ProvisioningLeaseLostError()
    const activeLease = startProvisioningLeaseHeartbeat(new OnboardingService(em.fork()), request.id, leaseHeldSince)
    lease = activeLease

    if (!await hasPersistedWorkspace(em, request)) throw new Error('[internal] Invalid onboarding workspace')
    const verifiedRequestId = request.id
    const verifiedTokenHash = request.tokenHash
    return await runOnboardingTenant(resolvedTenantId, async (container) => {
      const em = container.resolve('em') as EntityManager
      const service = new OnboardingService(em)
      const current = await service.findById(verifiedRequestId)
      if (!current || current.tokenHash !== verifiedTokenHash || current.status !== 'processing' || current.deletedAt || current.tenantId !== resolvedTenantId || current.organizationId !== resolvedOrganizationId) {
        throw new Error('[internal] Onboarding request changed')
      }
      const request = current
      const consentTimestamp = new Date()
      const clientIp = resolveConsentClientIp(req)
      const consentLogService =
        tryResolveOptional<ConsentLogService>(container, 'consentLogService')
        ?? createConsentLogService(em)

      if (request.termsAccepted !== false) {
        activeLease.assertHeld()
        const hasTermsSnapshot = Boolean(
          request.termsDocumentId
          || typeof request.termsDocumentVersion === 'number'
          || request.termsDocumentContentHash,
        )
        await runBestEffortProvisioningStep('terms-consent', async () => {
          await consentLogService.record({
            userId: resolvedUserId,
            tenantId: resolvedTenantId,
            organizationId: resolvedOrganizationId,
            consentType: 'terms',
            action: 'granted',
            occurredAt: consentTimestamp,
            source: 'onboarding',
            ipAddress: clientIp,
            document: hasTermsSnapshot
              ? {
                  id: request.termsDocumentId ?? null,
                  kind: 'terms',
                  version:
                    typeof request.termsDocumentVersion === 'number'
                      ? request.termsDocumentVersion
                      : null,
                  contentHash: request.termsDocumentContentHash ?? null,
                }
              : null,
            idempotencyKey: `onboarding:${request.id}:terms:granted`,
          })
        })
      }

      if (request.marketingConsent) {
        activeLease.assertHeld()
        // Recording consents is best-effort via ConsentLogService (isolated forked EM transaction
        // with DB-enforced idempotency): a failure here can neither abort provisioning nor poison
        // the request EM's unit of work before markCompleted runs.
        await runBestEffortProvisioningStep('marketing-consent', async () => {
          await consentLogService.record({
            userId: resolvedUserId,
            tenantId: resolvedTenantId,
            organizationId: resolvedOrganizationId,
            consentType: 'marketing_email',
            action: 'granted',
            occurredAt: consentTimestamp,
            source: 'onboarding',
            ipAddress: clientIp,
            document: null,
            label: request.marketingLabelHash
              ? { key: 'onboarding.form.marketingLabel', hash: request.marketingLabelHash }
              : null,
            idempotencyKey: `onboarding:${request.id}:marketing_email:granted`,
          })
        })
      }

      // Call module seedDefaults hooks. Each hook is best-effort and runs on its
      // own isolated EM fork: a single module's throw must not
      // strand the freshly provisioned workspace — the tenant/org/user already
      // exist and the request must still reach markCompleted so the user can sign
      // in. A per-module fork also keeps a failed module's unflushed unit of work
      // from leaking into (or aborting) the next module's flush. Failures are
      // logged for follow-up (deferred seedExamples is already non-fatal in the
      // same way).
      const modules = getModules()
      for (const mod of modules) {
        if (!mod.setup?.seedDefaults) continue
        activeLease.assertHeld()
        await runBestEffortProvisioningStep(`seedDefaults:${mod.id}`, () =>
          runOnboardingTenant(resolvedTenantId, async (seedContainer) => runModuleSetupHook({
            moduleId: mod.id,
            phase: 'seedDefaults',
            slowAfterMs: SEED_DEFAULTS_SLOW_AFTER_MS,
            run: () => mod.setup!.seedDefaults!({
              em: seedContainer.resolve('em') as EntityManager,
              tenantId: resolvedTenantId,
              organizationId: resolvedOrganizationId,
              container: seedContainer,
              creationSource: 'self-service',
            }),
          })),
        )
      }
      await runModuleIntegrationPresets({
        modules,
        context: {
          em,
          tenantId: resolvedTenantId,
          organizationId: resolvedOrganizationId,
          container,
          creationSource: 'self-service',
        },
        invoke: async (mod) => {
          throw new Error(
            `[internal] applyIntegrationPresets (${mod.id}) must never run during self-service onboarding`,
          )
        },
      })
      const heldSince = await activeLease.release()
      if (!heldSince) throw new ProvisioningLeaseLostError()
      const completed = await service.markCompleted(request, {
        tenantId: resolvedTenantId,
        organizationId: resolvedOrganizationId,
        userId: resolvedUserId,
      }, heldSince)
      if (!completed) throw new ProvisioningLeaseLostError()
      // TODO: Move deferred provisioning into a durable job keyed by request id so process restarts can resume
      // seedExamples/index rebuild/email dispatch instead of leaving completed requests stuck on preparing.
      after(async () => {
        await runDeferredProvisioning({
          requestId: request.id,
          tenantId: resolvedTenantId,
          organizationId: resolvedOrganizationId,
        })
      })
      return redirectToPreparing(baseUrl, resolvedTenantId, request.id)
    })
  } catch (error) {
    const heldSince = lease ? await lease.release() : request.processingStartedAt ?? null
    if (error instanceof ProvisioningLeaseLostError || !heldSince) {
      logger.warn('Verification stopped after losing the provisioning lease', { requestId: request.id, err: error })
      return redirectWithStatus(baseUrl, 'error')
    }
    if (error instanceof Error && error.message === 'USER_EXISTS') {
      await service.resetProcessing(request, heldSince)
      return redirectWithStatus(baseUrl, 'already_exists')
    }
    logger.error('Verification failed', { err: error })
    await service.resetProcessing(request, heldSince)
    return redirectWithStatus(baseUrl, 'error')
  }
}

export default GET

const onboardingTag = 'Onboarding'

const onboardingVerifyQuerySchema = z.object({
  token: onboardingVerifySchema.shape.token,
})

const onboardingVerifyDoc: OpenApiMethodDoc = {
  summary: 'Verify onboarding token',
  description: 'Validates the onboarding token, provisions the tenant, seeds demo data, and redirects the user to the login screen.',
  tags: [onboardingTag],
  query: onboardingVerifyQuerySchema,
  responses: [
    { status: 302, description: 'Redirect to onboarding UI or login' },
  ],
  errors: [
    { status: 403, description: 'Pending verification blocked by operator jurisdiction screening policy (plain-text English notice)' },
    { status: 503, description: 'Jurisdiction screening policy is misconfigured or unavailable (plain-text English notice)' },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: onboardingTag,
  summary: 'Onboarding verification redirect',
  methods: {
    GET: onboardingVerifyDoc,
  },
}
