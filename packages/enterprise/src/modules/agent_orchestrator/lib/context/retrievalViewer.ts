import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { SearchViewer } from '@open-mercato/shared/modules/search'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { intersectFeatureGrants, type FeatureGrantSet } from '@open-mercato/shared/security/features'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveInvoker } from '../access/agentInvokeAccess'
import { resolveEffectiveToolAcl, type EffectiveToolAcl } from '../identity/resolveEffectiveToolAcl'
import type { AgentInvoker, AgentRunAs } from '../runtime/persistence'
import type { AgentRegistryEntry } from '../sdk/defineAgent'

const logger = createLogger('agent_orchestrator').child({ component: 'retrieval-viewer' })

const API_KEY_SUBJECT_PREFIX = 'api_key:'

/**
 * Run identity & effective-ACL context from which `ContextResolver` constructs
 * a least-privilege `SearchViewer` for `searchService.search(...)`.
 *
 * When no caller identity is present (missing/empty `invoker` and `userId`),
 * `buildRetrievalSearchViewer` returns `undefined` so `SearchService` stays
 * fail-closed on visibility-filtered entities (e.g. document sections).
 */
export type ContextViewerInput = {
  /** Caller subject id (may be `api_key:<id>` for API-key callers; empty/missing fails closed). */
  userId?: string | null
  /** Explicit run invoker (takes precedence over `userId` when provided). */
  invoker?: AgentInvoker | null
  /** Bound agent principal (`runAs`), when the run executes under one. */
  runAs?: AgentRunAs | null
  /**
   * Pre-resolved effective tool ACL (from `resolveEffectiveToolAcl`). Reused
   * when the resolved caller subject matches `userId`; otherwise recomputed.
   */
  effectiveAcl?: EffectiveToolAcl | null
  /** Agent registry entry (or its `principal` slice) used when computing `resolveEffectiveToolAcl`. */
  agentEntry?: Pick<AgentRegistryEntry, 'principal'> | null
}

type ResolvedViewerIdentity =
  | { kind: 'user'; sub: string; userId: string }
  | { kind: 'api_key'; sub: string; keyId: string }

type RbacAclShape = {
  isSuperAdmin?: boolean
  features?: string[]
  organizations?: string[] | null
  [k: string]: unknown
}

type RbacServiceLike = {
  loadAcl?: (subject: string, scope: unknown) => Promise<RbacAclShape>
  loadAclWithEntityManager?: (em: unknown, subject: string, scope: unknown) => Promise<RbacAclShape>
  getEffectiveFeatures?: (subject: string, scope: unknown) => Promise<string[]>
  getGrantedFeatures?: (subject: string, scope: unknown) => Promise<string[]>
  getGrantedFeaturesWithEntityManager?: (em: unknown, subject: string, scope: unknown) => Promise<string[]>
  userHasAllFeatures?: (subject: string, required: string[], scope: unknown) => Promise<boolean>
  userHasAllFeaturesWithEntityManager?: (
    em: unknown,
    subject: string,
    required: string[],
    scope: unknown,
  ) => Promise<boolean>
  [k: string]: unknown
}

function parseRawSubject(raw: string | null | undefined): ResolvedViewerIdentity | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith(API_KEY_SUBJECT_PREFIX)) {
    const keyId = trimmed.slice(API_KEY_SUBJECT_PREFIX.length).trim()
    if (!keyId) return null
    return { kind: 'api_key', sub: `${API_KEY_SUBJECT_PREFIX}${keyId}`, keyId }
  }
  return { kind: 'user', sub: trimmed, userId: trimmed }
}

function resolveViewerIdentity(ctx: ContextViewerInput): ResolvedViewerIdentity | null {
  const invoker = resolveInvoker({
    invoker: ctx.invoker ?? undefined,
    userId: typeof ctx.userId === 'string' ? ctx.userId : '',
  })
  if (!invoker) return null
  switch (invoker.kind) {
    case 'api_key': {
      const keyId = typeof invoker.apiKeyId === 'string' ? invoker.apiKeyId.trim() : ''
      if (!keyId) return null
      return { kind: 'api_key', sub: `${API_KEY_SUBJECT_PREFIX}${keyId}`, keyId }
    }
    case 'user':
      return parseRawSubject(invoker.userId)
    case 'workflow':
      return parseRawSubject(invoker.actingUserId)
    case 'agent_token':
      return parseRawSubject(invoker.agentUserId)
  }
}

function canReuseEffectiveAcl(ctx: ContextViewerInput, identity: ResolvedViewerIdentity): boolean {
  if (!ctx.effectiveAcl) return false
  const rawUserId = typeof ctx.userId === 'string' ? ctx.userId.trim() : ''
  if (!rawUserId) return true
  return rawUserId === identity.sub
}

function clampLoadedAcl(loaded: RbacAclShape, effectiveGrant: FeatureGrantSet): RbacAclShape {
  const clamped = intersectFeatureGrants(
    {
      features: Array.isArray(loaded.features) ? loaded.features : [],
      isSuperAdmin: loaded.isSuperAdmin === true,
    },
    effectiveGrant,
  )
  return {
    ...loaded,
    features: [...clamped.features],
    isSuperAdmin: clamped.isSuperAdmin,
  }
}

function clampFeatureList(features: string[], effectiveGrant: FeatureGrantSet): string[] {
  const clamped = intersectFeatureGrants(
    { features: Array.isArray(features) ? features : [], isSuperAdmin: false },
    effectiveGrant,
  )
  return [...clamped.features]
}

/**
 * Wrap `rbacService` so every RBAC query issued by a `filterResults` hook (such
 * as `filterVisibleDocumentSections` → `evaluateAttachmentAccess`, `sales`,
 * `messages`, `staff`) for `expectedSub` is clamped to `effectiveAcl`.
 *
 * This guarantees that under `toolAcl: 'intersect'` + `runAs`, a visibility hook
 * that re-queries `rbacService` by `auth.sub` can never escalate beyond the
 * intersected run ACL (e.g. a super-admin caller remains non-superadmin and
 * loses features not held by the bound agent principal), while preserving live
 * organization-scope restrictions from RBAC.
 */
function clampRbacServiceForViewer(
  rbac: unknown,
  expectedSub: string,
  effectiveAcl: Pick<EffectiveToolAcl, 'features' | 'isSuperAdmin'>,
): unknown {
  if (!rbac || typeof rbac !== 'object') return rbac
  const targetRbac = rbac as RbacServiceLike
  const effectiveGrant: FeatureGrantSet = {
    features: [...effectiveAcl.features],
    isSuperAdmin: effectiveAcl.isSuperAdmin === true,
  }
  const hasEffectiveFeatures = (required: string[]): boolean =>
    authorizeFeatures(required, {
      grantedFeatures: effectiveGrant.features,
      unrestricted: effectiveGrant.isSuperAdmin,
    })

  return new Proxy(targetRbac, {
    get(target, prop, receiver) {
      if (prop === 'loadAcl' && typeof target.loadAcl === 'function') {
        const original = target.loadAcl.bind(target)
        return async (subject: string, scope: unknown): Promise<RbacAclShape> => {
          const loaded = await original(subject, scope)
          return subject === expectedSub ? clampLoadedAcl(loaded, effectiveGrant) : loaded
        }
      }
      if (prop === 'loadAclWithEntityManager' && typeof target.loadAclWithEntityManager === 'function') {
        const original = target.loadAclWithEntityManager.bind(target)
        return async (em: unknown, subject: string, scope: unknown): Promise<RbacAclShape> => {
          const loaded = await original(em, subject, scope)
          return subject === expectedSub ? clampLoadedAcl(loaded, effectiveGrant) : loaded
        }
      }
      if (prop === 'getEffectiveFeatures' && typeof target.getEffectiveFeatures === 'function') {
        const original = target.getEffectiveFeatures.bind(target)
        return async (subject: string, scope: unknown): Promise<string[]> => {
          const loaded = await original(subject, scope)
          return subject === expectedSub ? clampFeatureList(loaded, effectiveGrant) : loaded
        }
      }
      if (prop === 'getGrantedFeatures' && typeof target.getGrantedFeatures === 'function') {
        const original = target.getGrantedFeatures.bind(target)
        return async (subject: string, scope: unknown): Promise<string[]> => {
          const loaded = await original(subject, scope)
          return subject === expectedSub ? clampFeatureList(loaded, effectiveGrant) : loaded
        }
      }
      if (prop === 'getGrantedFeaturesWithEntityManager' && typeof target.getGrantedFeaturesWithEntityManager === 'function') {
        const original = target.getGrantedFeaturesWithEntityManager.bind(target)
        return async (em: unknown, subject: string, scope: unknown): Promise<string[]> => {
          const loaded = await original(em, subject, scope)
          return subject === expectedSub ? clampFeatureList(loaded, effectiveGrant) : loaded
        }
      }
      if (prop === 'userHasAllFeatures' && typeof target.userHasAllFeatures === 'function') {
        const original = target.userHasAllFeatures.bind(target)
        return async (subject: string, required: string[], scope: unknown): Promise<boolean> => {
          if (subject === expectedSub && !hasEffectiveFeatures(required)) return false
          return original(subject, required, scope)
        }
      }
      if (prop === 'userHasAllFeaturesWithEntityManager' && typeof target.userHasAllFeaturesWithEntityManager === 'function') {
        const original = target.userHasAllFeaturesWithEntityManager.bind(target)
        return async (em: unknown, subject: string, required: string[], scope: unknown): Promise<boolean> => {
          if (subject === expectedSub && !hasEffectiveFeatures(required)) return false
          return original(em, subject, required, scope)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/**
 * Create a lightweight container proxy that clamps `rbacService` reads for
 * `expectedSub` to `effectiveAcl` while forwarding all other service lookups
 * (`em`, `queryEngine`, `authPrincipalService`, etc.) unchanged.
 */
export function createEffectiveAclViewerContainer(
  container: AwilixContainer,
  expectedSub: string,
  effectiveAcl: Pick<EffectiveToolAcl, 'features' | 'isSuperAdmin'>,
): AwilixContainer {
  let cachedWrappedRbac: { raw: unknown; wrapped: unknown } | null = null
  return new Proxy(container, {
    get(target, prop, receiver) {
      if (prop === 'resolve') {
        return (name: string, ...args: unknown[]) => {
          const resolved = (target.resolve as (serviceName: string, ...rest: unknown[]) => unknown)(name, ...args)
          if (name !== 'rbacService') return resolved
          if (cachedWrappedRbac && cachedWrappedRbac.raw === resolved) return cachedWrappedRbac.wrapped
          const wrapped = clampRbacServiceForViewer(resolved, expectedSub, effectiveAcl)
          cachedWrappedRbac = { raw: resolved, wrapped }
          return wrapped
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/**
 * Build a least-privilege `SearchViewer` for Agent Orchestrator context
 * retrieval from the run's identity and effective ACL (`runAs` + `toolAcl`).
 *
 * Returns `undefined` (fail-closed) when:
 * - tenant or organization scope is empty;
 * - no caller identity is present;
 * - effective ACL resolution throws (e.g. missing required principal).
 */
export async function buildRetrievalSearchViewer(
  container: AwilixContainer,
  args: {
    tenantId: string
    organizationId: string
    capability: string
    viewerContext?: ContextViewerInput | null
  },
): Promise<SearchViewer | undefined> {
  const { tenantId, organizationId, capability, viewerContext } = args
  if (!tenantId.trim() || !organizationId.trim() || !viewerContext) return undefined

  const identity = resolveViewerIdentity(viewerContext)
  if (!identity) return undefined

  let effectiveAcl: EffectiveToolAcl
  if (viewerContext.effectiveAcl && canReuseEffectiveAcl(viewerContext, identity)) {
    effectiveAcl = viewerContext.effectiveAcl
  } else {
    try {
      effectiveAcl = await resolveEffectiveToolAcl(container, capability, viewerContext.agentEntry, {
        tenantId,
        organizationId,
        userId: identity.sub,
        ...(viewerContext.invoker ? { invoker: viewerContext.invoker } : {}),
        ...(viewerContext.runAs ? { runAs: viewerContext.runAs } : {}),
      })
    } catch (error) {
      logger.warn('failed to resolve effective ACL for retrieval viewer; falling back to fail-closed search', {
        capability,
        error: error instanceof Error ? error.message : String(error),
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.retrieval_viewer_acl_failed',
        attributes: { capability },
      })
      return undefined
    }
  }

  const auth: NonNullable<AuthContext> = {
    sub: identity.sub,
    tenantId,
    orgId: organizationId,
    features: [...effectiveAcl.features],
    isSuperAdmin: effectiveAcl.isSuperAdmin === true,
    ...(identity.kind === 'api_key'
      ? { isApiKey: true, keyId: identity.keyId }
      : { userId: identity.userId }),
  }

  return {
    auth,
    container: createEffectiveAclViewerContainer(container, identity.sub, effectiveAcl),
  }
}
