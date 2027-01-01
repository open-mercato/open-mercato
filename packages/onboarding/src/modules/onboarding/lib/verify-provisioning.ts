import { after } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getPasswordHasher } from '@open-mercato/shared/lib/auth/passwordHasher'
import { isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import {
  resolveEncryptionKeyId,
  type TenantDataEncryptionService,
} from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { runWithContainerWritePin } from '@open-mercato/shared/lib/encryption/writeKeyPin'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { runModuleIntegrationPresets } from '@open-mercato/shared/modules/setup'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { setupInitialTenant } from '@open-mercato/core/modules/auth/lib/setup-app'
import {
  createConsentLogService,
  type ConsentLogService,
} from '@open-mercato/core/modules/auth/lib/consentLogService'
import type { OnboardingRequest } from '../data/entities'
import {
  OnboardingService,
  type ConfirmedOnboardingDetails,
} from './service'
import { sendWorkspaceReadyEmail } from './ready-email'
import {
  resolveProvisioningIds,
  runDeferredProvisioning,
} from './deferred-provisioning'
import {
  tryResolveOptional,
  type ResolvableContainer,
} from './optionalLegalServices'
import { resolveConsentClientIp } from './consentClientIp'
import { runBestEffortProvisioningStep } from './provisioning'
import {
  ProvisioningLeaseLostError,
  isProvisioningLeaseActive,
  startProvisioningLeaseHeartbeat,
  type ProvisioningLease,
  ONBOARDING_PROCESSING_LOCK_MS,
} from './provisioning-lease'
import {
  hasPersistedWorkspace,
  runOnboardingTenant,
  withOnboardingSlowStepWarning,
} from './tenant-continuation'

const logger = createLogger('onboarding').child({ component: 'verify' })
const SEED_DEFAULTS_SLOW_AFTER_MS = 15_000
const ONBOARDING_REQUEST_KEY_ID = resolveEncryptionKeyId('onboarding:onboarding_request', 'system', null)

export type VerifyTokenResolution =
  | { kind: 'invalid' }
  | { kind: 'preparing'; tenantId: string | null; requestId: string }
  | { kind: 'login'; tenantId: string }
  | { kind: 'pending'; request: OnboardingRequest }

export type ProvisionVerifiedResult =
  | { kind: 'invalid' }
  | { kind: 'preparing'; tenantId: string | null; requestId: string }
  | { kind: 'login'; tenantId: string }
  | { kind: 'already_exists' }
  | { kind: 'error' }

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

async function seedWorkspaceDefaults(
  tenantContainer: Awaited<ReturnType<typeof createRequestContainer>>,
  tenantId: string,
  organizationId: string,
  activeLease: ProvisioningLease,
) {
  const modules = getModules()
  for (const mod of modules) {
    if (!mod.setup?.seedDefaults) continue
    activeLease.assertHeld()
    await runBestEffortProvisioningStep(`seedDefaults:${mod.id}`, () =>
      runOnboardingTenant(tenantId, async (seedContainer) => runModuleSetupHook({
        moduleId: mod.id,
        phase: 'seedDefaults',
        slowAfterMs: SEED_DEFAULTS_SLOW_AFTER_MS,
        run: () => mod.setup!.seedDefaults!({
          em: seedContainer.resolve('em') as EntityManager,
          tenantId,
          organizationId,
          container: seedContainer,
          creationSource: 'self-service',
        }),
      })),
    )
  }
  await runModuleIntegrationPresets({
    modules,
    context: {
      em: tenantContainer.resolve('em') as EntityManager,
      tenantId,
      organizationId,
      container: tenantContainer,
      creationSource: 'self-service',
    },
    invoke: async (mod) => {
      throw new Error(
        `[internal] applyIntegrationPresets (${mod.id}) must never run during self-service onboarding`,
      )
    },
  })
}

export async function resumeWorkspaceSetup(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  request: OnboardingRequest,
) {
  const ids = resolveProvisioningIds(request)
  if (!ids || request.status !== 'processing' || request.deletedAt || isProvisioningLeaseActive(request.processingStartedAt)) return false
  const em = container.resolve('em') as EntityManager
  const service = new OnboardingService(em)
  const heldSince = await service.updateProvisioningIds(request, ids)
  if (!heldSince) return false
  const lease = startProvisioningLeaseHeartbeat(new OnboardingService(em.fork()), request.id, heldSince)
  let currentLease: Date | null
  try {
    await seedWorkspaceDefaults(container, ids.tenantId, ids.organizationId, lease)
  } finally {
    currentLease = await lease.release()
  }
  return currentLease !== null && service.markCompleted(request, ids, currentLease)
}

export async function completeProvisionedRequest(request: OnboardingRequest) {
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
    if (current.userId !== ids.userId || !await resumeWorkspaceSetup(container, current)) return null
    after(async () => {
      await runDeferredProvisioning({ requestId: current.id, tenantId: ids.tenantId, organizationId: ids.organizationId })
    })
    return ids
  })
}

async function awaitWorkspaceBinding(em: EntityManager, request: OnboardingRequest) {
  const service = new OnboardingService(em.fork())
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    const current = await service.findById(request.id)
    if (!current || current.deletedAt || current.tokenHash !== request.tokenHash) {
      return { kind: 'invalid' } as const
    }
    if (current.status === 'pending' && current.expiresAt > new Date() && !current.tenantId) {
      return { kind: 'preparing', tenantId: null, requestId: request.id } as const
    }
    if (current.status !== 'completed' && (current.status !== 'processing' || current.expiresAt <= new Date())) {
      return { kind: 'invalid' } as const
    }
    if (!current.tenantId) continue
    if (!await hasPersistedWorkspace(em, current)) return { kind: 'invalid' } as const
    if (current.status === 'completed' && current.preparationCompletedAt) {
      return { kind: 'login', tenantId: current.tenantId } as const
    }
    return { kind: 'preparing', tenantId: current.tenantId, requestId: request.id } as const
  }
  return { kind: 'preparing', tenantId: null, requestId: request.id } as const
}

export async function resolveOnboardingVerifyTokenState(
  em: EntityManager,
  token: string,
): Promise<VerifyTokenResolution> {
  const service = new OnboardingService(em)
  const request = await service.findByToken(token)
  if (!request) {
    return { kind: 'invalid' }
  }
  if (request.expiresAt <= new Date() && request.status !== 'completed') {
    return { kind: 'invalid' }
  }
  if (request.tenantId && !await hasPersistedWorkspace(em, request)) {
    return { kind: 'invalid' }
  }
  if (request.status === 'completed' && request.tenantId) {
    if (!request.preparationCompletedAt) {
      return { kind: 'preparing', tenantId: request.tenantId, requestId: request.id }
    }
    if (!request.readyEmailSentAt) {
      const tenantId = request.tenantId
      after(async () => {
        await sendWorkspaceReadyEmail({
          requestId: request.id,
          tenantId,
        }).catch((error) => {
          logger.error('Retry ready email failed', {
            requestId: request.id,
            tenantId,
            organizationId: request.organizationId,
            err: error,
          })
          getTelemetryRuntime()?.reportError(error, {
            module: 'onboarding',
            code: 'onboarding.verify_ready_email_retry_failed',
          })
        })
      })
    }
    return { kind: 'login', tenantId: request.tenantId }
  }

  const processingStartedAt = request.processingStartedAt?.getTime() ?? 0
  const processingFresh = request.status === 'processing' && processingStartedAt > Date.now() - ONBOARDING_PROCESSING_LOCK_MS
  if (processingFresh) {
    if (!request.tenantId) return awaitWorkspaceBinding(em, request)
    const recovered = await completeProvisionedRequest(request)
    if (recovered) return { kind: 'preparing', tenantId: recovered.tenantId, requestId: request.id }
    return { kind: 'preparing', tenantId: request.tenantId ?? null, requestId: request.id }
  }
  if (request.status === 'processing' && !processingFresh) {
    const recovered = await completeProvisionedRequest(request)
    if (recovered) return { kind: 'preparing', tenantId: recovered.tenantId, requestId: request.id }
    if (request.tenantId) return { kind: 'preparing', tenantId: request.tenantId, requestId: request.id }
    await service.resetProcessing(request)
  }
  if (request.status !== 'pending') {
    return { kind: 'invalid' }
  }
  return { kind: 'pending', request }
}

function resolveOptionalEncryptionService(
  container: ResolvableContainer,
): TenantDataEncryptionService | null {
  try {
    if (typeof container.hasRegistration === 'function' && !container.hasRegistration('tenantEncryptionService')) {
      return null
    }
    const candidate = container.resolve<TenantDataEncryptionService | null | undefined>('tenantEncryptionService')
    if (!candidate || typeof candidate.encryptEntityPayload !== 'function') {
      return null
    }
    return candidate
  } catch {
    return null
  }
}

async function encryptConfirmedDetailsIfEnabled(
  container: ResolvableContainer,
  confirmedDetails: ConfirmedOnboardingDetails,
): Promise<ConfirmedOnboardingDetails> {
  if (!isTenantDataEncryptionEnabled()) {
    return confirmedDetails
  }
  const encryptionService = resolveOptionalEncryptionService(container)
  if (!encryptionService) {
    return confirmedDetails
  }
  const encrypted = await runWithContainerWritePin(container, ONBOARDING_REQUEST_KEY_ID, () =>
    encryptionService.encryptEntityPayload(
      'onboarding:onboarding_request',
      {
        first_name: confirmedDetails.firstName,
        last_name: confirmedDetails.lastName,
        organization_name: confirmedDetails.organizationName,
      },
      null,
      null,
    ),
  )
  return {
    firstName: String(encrypted.first_name ?? confirmedDetails.firstName),
    lastName: String(encrypted.last_name ?? confirmedDetails.lastName),
    organizationName: String(encrypted.organization_name ?? confirmedDetails.organizationName),
  }
}

export async function provisionVerifiedOnboardingRequest(args: {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  em: EntityManager
  req: Request
  request: OnboardingRequest
  confirmedDetails: ConfirmedOnboardingDetails
  password: string
}): Promise<ProvisionVerifiedResult> {
  const { container, em, req, request, confirmedDetails, password } = args
  const service = new OnboardingService(em)

  let persistedDetails: ConfirmedOnboardingDetails
  try {
    persistedDetails = await encryptConfirmedDetailsIfEnabled(container, confirmedDetails)
  } catch (error) {
    logger.error('Failed to encrypt confirmed onboarding details', { requestId: request.id, err: error })
    getTelemetryRuntime()?.reportError(error, {
      module: 'onboarding',
      code: 'onboarding.verify_encryption_unavailable',
    })
    return { kind: 'error' }
  }

  const claimed = await service.startProcessing(request, new Date(), confirmedDetails, persistedDetails)
  if (!claimed) {
    // A concurrent verify request already claimed this token (pending -> processing).
    // Re-read on a fresh fork — the request EM's identity map still holds the stale
    // pre-claim copy — and route off the winner's committed state instead of re-running
    // provisioning, which would throw USER_EXISTS and could strand the request (#2742).
    const currentService = new OnboardingService(em.fork())
    const current = await currentService.findById(request.id)
    if (current && (
      current.tokenHash !== request.tokenHash ||
      (current.status === 'pending' && current.expiresAt <= new Date())
    )) {
      return { kind: 'invalid' }
    }
    if (current?.status === 'completed' && current.tenantId) {
      return current.preparationCompletedAt
        ? { kind: 'login', tenantId: current.tenantId }
        : { kind: 'preparing', tenantId: current.tenantId, requestId: request.id }
    }
    if (current?.status === 'processing') {
      const recovered = await completeProvisionedRequest(current)
      if (recovered) return { kind: 'preparing', tenantId: recovered.tenantId, requestId: request.id }
    }
    if (!current?.tenantId) return awaitWorkspaceBinding(em, request)
    return { kind: 'preparing', tenantId: current.tenantId, requestId: request.id }
  }

  // From here on the request row is written only through lease-guarded native updates.
  // Detach it from the request EM so a flush issued by provisioning code sharing that EM
  // (setup hooks resolve services from the request container) cannot write its stale
  // in-memory processing_started_at over a renewed lease and lose the claim.
  em.getUnitOfWork().unsetIdentity(request)

  let lease: ProvisioningLease | null = null

  try {
    const hashedPassword = await getPasswordHasher().hash(password)
    const setupResult = await setupInitialTenant(em, {
      container,
      orgName: confirmedDetails.organizationName,
      includeDerivedUsers: false,
      failIfUserExists: true,
      primaryUserRoles: ['admin'],
      includeSuperadminRole: false,
      primaryUser: {
        email: request.email,
        firstName: confirmedDetails.firstName,
        lastName: confirmedDetails.lastName,
        displayName: `${confirmedDetails.firstName} ${confirmedDetails.lastName}`.trim(),
        hashedPassword,
        confirm: true,
      },
      modules: getModules(),
    })

    const resolvedTenantId = String(setupResult.tenantId)
    const resolvedOrganizationId = String(setupResult.organizationId)

    const mainUserSnapshot = setupResult.users.find((entry) => entry.user.email === request.email)
    if (!mainUserSnapshot) throw new Error('USER_NOT_CREATED')
    const resolvedUserId = String(mainUserSnapshot.user.id)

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

    return await runOnboardingTenant(resolvedTenantId, async (tenantContainer) => {
      const tenantEm = tenantContainer.resolve('em') as EntityManager
      const tenantService = new OnboardingService(tenantEm)
      const current = await tenantService.findById(verifiedRequestId)
      if (!current || current.tokenHash !== verifiedTokenHash || current.status !== 'processing' || current.deletedAt || current.tenantId !== resolvedTenantId || current.organizationId !== resolvedOrganizationId) {
        throw new Error('[internal] Onboarding request changed')
      }
      const consentTimestamp = new Date()
      const clientIp = resolveConsentClientIp(req)
      const consentLogService =
        tryResolveOptional<ConsentLogService>(tenantContainer, 'consentLogService')
        ?? createConsentLogService(tenantEm)

      if (current.termsAccepted !== false) {
        activeLease.assertHeld()
        const hasTermsSnapshot = Boolean(
          current.termsDocumentId
          || typeof current.termsDocumentVersion === 'number'
          || current.termsDocumentContentHash,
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
                  id: current.termsDocumentId ?? null,
                  kind: 'terms',
                  version:
                    typeof current.termsDocumentVersion === 'number'
                      ? current.termsDocumentVersion
                      : null,
                  contentHash: current.termsDocumentContentHash ?? null,
                }
              : null,
            idempotencyKey: `onboarding:${current.id}:terms:granted`,
          })
        })
      }

      if (current.marketingConsent) {
        activeLease.assertHeld()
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
            label: current.marketingLabelHash
              ? { key: 'onboarding.form.marketingLabel', hash: current.marketingLabelHash }
              : null,
            idempotencyKey: `onboarding:${current.id}:marketing_email:granted`,
          })
        })
      }

      await seedWorkspaceDefaults(tenantContainer, resolvedTenantId, resolvedOrganizationId, activeLease)
      const heldSince = await activeLease.release()
      if (!heldSince) throw new ProvisioningLeaseLostError()
      const completed = await tenantService.markCompleted(current, {
        tenantId: resolvedTenantId,
        organizationId: resolvedOrganizationId,
        userId: resolvedUserId,
      }, heldSince)
      if (!completed) throw new ProvisioningLeaseLostError()
      after(async () => {
        await runDeferredProvisioning({
          requestId: current.id,
          tenantId: resolvedTenantId,
          organizationId: resolvedOrganizationId,
        })
      })
      return { kind: 'preparing', tenantId: resolvedTenantId, requestId: current.id }
    })
  } catch (error) {
    const heldSince = lease ? await lease.release() : request.processingStartedAt ?? null
    if (error instanceof ProvisioningLeaseLostError || !heldSince) {
      logger.warn('Verification stopped after losing the provisioning lease', { requestId: request.id, err: error })
      return { kind: 'error' }
    }
    if (error instanceof Error && error.message === 'USER_EXISTS') {
      await service.resetProcessing(request, heldSince)
      return { kind: 'already_exists' }
    }
    logger.error('Verification failed', { err: error })
    getTelemetryRuntime()?.reportError(error, {
      module: 'onboarding',
      code: 'onboarding.verify_provisioning_failed',
    })
    if (!resolveProvisioningIds(request)) await service.resetProcessing(request, heldSince)
    return { kind: 'error' }
  }
}
