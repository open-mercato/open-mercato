import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { runWithCacheTenant } from '@open-mercato/cache/tenantContext'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { invalidateTenantBrandingCache } from '@open-mercato/shared/lib/branding/tenantBranding'
import type { BrandStyle } from '@open-mercato/shared/lib/branding/brand-style'
import type { CommandHandler, CommandReplayAuthorizationArgs, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import {
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { BrandingLogoAsset, BrandingProfile } from '../data/entities'
import { emitBrandingProfilesEvent, type BrandingProfilesEventId } from '../events'
import { cleanupOrphanedBrandingAssets, withBrandingAssetLock, type BrandingReplayHistory } from '../lib/assets'
import {
  buildBrandingLogoUrl,
  decodeAndValidateLogoDataUrl,
  LogoValidationError,
} from '../lib/logo'
import { resolveStoredBrandStyle, deriveBrandStyle } from '../lib/palette'

export type BrandingProfileSnapshot = {
  id: string
  tenantId: string
  productName: string | null
  primaryColor: string | null
  accentColor: string | null
  style: BrandStyle | null
  logoLightAssetId: string | null
  logoDarkAssetId: string | null
  applyToLogin: boolean
  applyToPortal: boolean
  isActive: boolean
  deletedAt: string | null
}

export type SaveBrandingProfileInput = {
  tenantId: string
  productName: string | null
  primaryColor: string | null
  accentColor: string | null
  primaryForeground?: string
  accentForeground?: string
  /** `undefined` = keep existing, `null` = remove, `data:image/...` = decode & create write-once asset. */
  logoLight?: string | null
  logoDark?: string | null
  /** Replay-only asset ID references (stored in redoInput instead of base64 blobs). */
  logoLightAssetId?: string | null
  logoDarkAssetId?: string | null
  applyToLogin: boolean
  applyToPortal: boolean
}

export type SaveBrandingProfileRedoInput = {
  tenantId: string
  productName: string | null
  primaryColor: string | null
  accentColor: string | null
  primaryForeground?: string
  accentForeground?: string
  logoLightAssetId: string | null
  logoDarkAssetId: string | null
  applyToLogin: boolean
  applyToPortal: boolean
}

export type BrandingProfileLogoSummary = {
  url: string
  bytes: number
  mimeType: string
}

export type SerializedBrandingProfile = {
  id: string
  productName: string | null
  primaryColor: string | null
  accentColor: string | null
  logoLight: BrandingProfileLogoSummary | null
  logoDark: BrandingProfileLogoSummary | null
  applyToLogin: boolean
  applyToPortal: boolean
  style: BrandStyle | null
  updatedAt: string
}

export type SaveBrandingProfileResult = {
  profile: SerializedBrandingProfile
  snapshot: BrandingProfileSnapshot
  redoInput: SaveBrandingProfileRedoInput
}

export type ResetBrandingProfileInput = {
  tenantId: string
}

export type ResetBrandingProfileResult = {
  ok: true
  profileId: string | null
  tenantId: string
}

type BrandingUndoEnvelope = {
  before: BrandingProfileSnapshot | null
  after?: BrandingProfileSnapshot | null
  tenantId?: string
  profileId?: string | null
}

export function serializeBrandingProfileSnapshot(profile: BrandingProfile | null): BrandingProfileSnapshot | null {
  if (!profile) return null
  return {
    id: String(profile.id),
    tenantId: String(profile.tenantId),
    productName: profile.productName ?? null,
    primaryColor: profile.primaryColor ?? null,
    accentColor: profile.accentColor ?? null,
    style: profile.style ?? null,
    logoLightAssetId: profile.logoLightAssetId ? String(profile.logoLightAssetId) : null,
    logoDarkAssetId: profile.logoDarkAssetId ? String(profile.logoDarkAssetId) : null,
    applyToLogin: Boolean(profile.applyToLogin),
    applyToPortal: Boolean(profile.applyToPortal),
    isActive: Boolean(profile.isActive),
    deletedAt: profile.deletedAt ? new Date(profile.deletedAt).toISOString() : null,
  }
}

export function serializeBrandingProfileResponse(
  profile: BrandingProfile,
  assets: {
    light?: Pick<BrandingLogoAsset, 'sha256' | 'byteSize' | 'mimeType'> | null
    dark?: Pick<BrandingLogoAsset, 'sha256' | 'byteSize' | 'mimeType'> | null
  },
): SerializedBrandingProfile {
  const tenantId = String(profile.tenantId)
  return {
    id: String(profile.id),
    productName: profile.productName ?? null,
    primaryColor: profile.primaryColor ?? null,
    accentColor: profile.accentColor ?? null,
    logoLight: assets.light
      ? {
          url: buildBrandingLogoUrl(tenantId, 'light', assets.light.sha256),
          bytes: assets.light.byteSize,
          mimeType: assets.light.mimeType,
        }
      : null,
    logoDark: assets.dark
      ? {
          url: buildBrandingLogoUrl(tenantId, 'dark', assets.dark.sha256),
          bytes: assets.dark.byteSize,
          mimeType: assets.dark.mimeType,
        }
      : null,
    applyToLogin: Boolean(profile.applyToLogin),
    applyToPortal: Boolean(profile.applyToPortal),
    style: resolveStoredBrandStyle(profile),
    updatedAt: (profile.updatedAt instanceof Date ? profile.updatedAt : new Date(profile.updatedAt ?? Date.now())).toISOString(),
  }
}

/**
 * Post-commit cache invalidation for both the branding resolver and the admin nav cache
 * inside the exact same tenant cache namespace (`runWithCacheTenant(tenantId, …)`).
 * Never deletes the shared `tenant:{id}` tag.
 */
export async function invalidateBrandingAndNavCaches(
  container: AppContainer,
  tenantId: string,
): Promise<void> {
  await invalidateTenantBrandingCache(container, tenantId)
  try {
    if (typeof container.hasRegistration === 'function' && !container.hasRegistration('cache')) {
      return
    }
    const cache = container.resolve('cache') as {
      deleteByTags?: (tags: string[]) => Promise<unknown>
    } | null
    if (cache?.deleteByTags) {
      await runWithCacheTenant(tenantId, () =>
        cache.deleteByTags!([`nav:sidebar:tenant:${tenantId}`]),
      )
    }
  } catch (error) {
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'branding_profiles',
        code: 'branding_profiles.nav_cache_invalidate_failed',
      })
    } catch {
      // Non-fatal telemetry failure
    }
  }
}

async function emitPostCommitSideEffects(
  ctx: CommandRuntimeContext,
  tenantId: string,
  profileId: string | null,
  eventId: BrandingProfilesEventId,
  options?: { runAssetCleanup?: boolean; protectAssetIds?: readonly (string | null | undefined)[] },
): Promise<void> {
  await invalidateBrandingAndNavCaches(ctx.container as AppContainer, tenantId)
  if (!ctx.bulkImport?.skipEvents) {
    try {
      await emitBrandingProfilesEvent(eventId, { tenantId, profileId }, { persistent: false })
    } catch (error) {
      try {
        getTelemetryRuntime()?.reportError(error, {
          module: 'branding_profiles',
          code: 'branding_profiles.event_emit_failed',
        })
      } catch {
        // Event broadcast failure must never fail a committed write
      }
    }
  }
  if (options?.runAssetCleanup) {
    try {
      const em = ctx.container.resolve('em') as EntityManager
      await cleanupOrphanedBrandingAssets({
        em,
        history: tryResolve<BrandingReplayHistory>(ctx.container, 'actionLogService'),
        tenantId,
        protectAssetIds: options.protectAssetIds,
      })
    } catch (error) {
      try {
        getTelemetryRuntime()?.reportError(error, {
          module: 'branding_profiles',
          code: 'branding_profiles.asset_cleanup_failed',
        })
      } catch {
        // Post-commit cleanup is best-effort and must never fail a committed write
      }
    }
  }
}

function resolveCommandEm(ctx: CommandRuntimeContext): EntityManager {
  return ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
}

async function authorizeBrandingReplay({
  operation,
  input,
  ctx,
  logEntry,
}: CommandReplayAuthorizationArgs<{ tenantId: string }>): Promise<void> {
  const auth = ctx.auth
  const tenantId = auth?.tenantId
  const envelope = extractUndoPayload<BrandingUndoEnvelope>(logEntry)
  const scopedTenantIds = [
    ctx.tenantId,
    envelope?.tenantId,
    envelope?.before?.tenantId,
    envelope?.after?.tenantId,
    (logEntry.snapshotBefore as BrandingProfileSnapshot | null | undefined)?.tenantId,
    (logEntry.snapshotAfter as BrandingProfileSnapshot | null | undefined)?.tenantId,
  ]
  if (
    auth?.sub && tenantId && logEntry.tenantId === tenantId
    && (operation !== 'redo' || input?.tenantId === tenantId)
    && scopedTenantIds.every((candidate) => candidate == null || candidate === tenantId)
  ) {
    const rbac = ctx.container.resolve<RbacService>('rbacService')
    const access = await rbac.resolveFeatureOrganizationAccessWithEntityManager(
      resolveCommandEm(ctx),
      auth.sub,
      ['branding_profiles.manage'],
      { tenantId },
    )
    if (access.unrestricted) return
  }
  const { translate } = await resolveTranslations()
  throw forbidden(translate('api.errors.forbidden', 'Forbidden'))
}

async function loadAssetSummary(
  em: EntityManager,
  tenantId: string,
  assetId: string | null,
): Promise<Pick<BrandingLogoAsset, 'id' | 'sha256' | 'byteSize' | 'mimeType'> | null> {
  if (!assetId) return null
  return findOneWithDecryption(
    em,
    BrandingLogoAsset,
    { id: assetId, tenantId },
    { fields: ['id', 'sha256', 'byteSize', 'mimeType'] },
    { tenantId },
  )
}

function applySnapshotToProfile(profile: BrandingProfile, snapshot: BrandingProfileSnapshot): void {
  profile.productName = snapshot.productName
  profile.primaryColor = snapshot.primaryColor
  profile.accentColor = snapshot.accentColor
  profile.style = snapshot.style
  profile.logoLightAssetId = snapshot.logoLightAssetId
  profile.logoDarkAssetId = snapshot.logoDarkAssetId
  profile.applyToLogin = snapshot.applyToLogin
  profile.applyToPortal = snapshot.applyToPortal
  profile.isActive = snapshot.isActive
  profile.deletedAt = snapshot.deletedAt ? new Date(snapshot.deletedAt) : null
  profile.updatedAt = new Date()
}

function translateLogoError(code: LogoValidationError['code'], translate: TranslateWithFallbackFn): string {
  switch (code) {
    case 'too_large':
      return translate('branding_profiles.errors.logoTooLarge', 'Logo file exceeds the 256 KB limit.')
    case 'unsupported_mime':
      return translate('branding_profiles.errors.logoUnsupportedType', 'Only PNG, JPEG, and WebP logos are supported.')
    case 'invalid_image':
      return translate('branding_profiles.errors.logoDecodeFailed', 'Could not decode the selected image file.')
    case 'invalid_dimensions':
      return translate('branding_profiles.errors.logoInvalidDimensions', 'Logo dimensions must be at most 4096 × 4096 pixels.')
    default:
      return translate('branding_profiles.errors.invalidLogo', 'Invalid logo image. Use PNG, JPEG, or WebP up to 256 KB.')
  }
}

async function decodeProfileLogo(field: 'logoLight' | 'logoDark', dataUrl: string | null | undefined) {
  if (typeof dataUrl !== 'string') return null
  try {
    return await decodeAndValidateLogoDataUrl(dataUrl)
  } catch (error) {
    if (!(error instanceof LogoValidationError)) throw error
    const { translate } = await resolveTranslations()
    const message = translateLogoError(error.code, translate)
    throw new CrudHttpError(422, { error: message, fieldErrors: { [field]: message } })
  }
}

function buildContrastErrorPayload(
  contrast: ReturnType<typeof deriveBrandStyle>['contrast'],
  translate: TranslateWithFallbackFn,
): Record<string, unknown> {
  const failing = contrast.filter((entry) => entry.status === 'fail')
  const fieldErrors: Record<string, string> = {}
  for (const entry of failing) {
    const field = entry.pair.startsWith('accent') ? 'accentColor' : 'primaryColor'
    if (!fieldErrors[field]) {
      const ratios = { ratio: entry.ratio, required: entry.required }
      fieldErrors[field] = entry.suggestedForeground && entry.suggestedRatio !== undefined
        ? translate(
          'branding_profiles.errors.contrastBelowWithSuggestion',
          'Contrast ratio {ratio}:1 is below {required}:1. Use {foreground} ({suggestedRatio}:1) or adjust the color.',
          { ...ratios, foreground: entry.suggestedForeground, suggestedRatio: entry.suggestedRatio },
        )
        : translate('branding_profiles.errors.contrastBelow', 'Contrast ratio {ratio}:1 is below {required}:1.', ratios)
    }
  }
  return {
    error: translate(
      'branding_profiles.errors.contrastFailed',
      'One or more color pairs fail WCAG 2.1 contrast requirements (4.5:1).',
    ),
    fieldErrors,
    contrast: contrast.map(({ pair, mode, ratio, required, status, suggestedForeground, suggestedRatio }) => ({
      pair,
      mode,
      ratio,
      required,
      status,
      ...(suggestedForeground ? { suggestedForeground, suggestedRatio } : {}),
    })),
  }
}

export const saveBrandingProfileCommand: CommandHandler<
  SaveBrandingProfileInput,
  SaveBrandingProfileResult
> = {
  id: 'branding_profiles.profile.save',
  isUndoable: true,
  replayAuthorization: { features: ['branding_profiles.manage'], tenantWide: true },
  authorizeReplay: authorizeBrandingReplay,
  async prepare(input, ctx) {
    ensureTenantScope(ctx, input.tenantId)
    const em = resolveCommandEm(ctx)
    const existing = await findOneWithDecryption(
      em,
      BrandingProfile,
      { tenantId: input.tenantId, deletedAt: null },
      {},
      { tenantId: input.tenantId },
    )
    return { before: serializeBrandingProfileSnapshot(existing) }
  },
  async execute(input, ctx) {
    const tenantId = input.tenantId
    ensureTenantScope(ctx, tenantId)
    await requireTenantWideWriteAccess({
      container: ctx.container,
      userId: ctx.auth?.sub,
      tenantId,
      features: ['branding_profiles.manage'],
      systemActor: ctx.systemActor === true && !ctx.auth,
    })
    const derived = deriveBrandStyle({
      primaryColor: input.primaryColor,
      accentColor: input.accentColor,
      primaryForeground: input.primaryForeground,
      accentForeground: input.accentForeground,
    })
    if (!derived.valid) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(422, buildContrastErrorPayload(derived.contrast, translate))
    }

    const decodedLight = await decodeProfileLogo('logoLight', input.logoLight)
    const decodedDark = await decodeProfileLogo('logoDark', input.logoDark)

    const em = resolveCommandEm(ctx)
    const committed = await withBrandingAssetLock(em, tenantId, async (txEm) => {
      let profile = await findOneWithDecryption(
        txEm,
        BrandingProfile,
        { tenantId, deletedAt: null },
        {},
        { tenantId },
      )

      if (profile) {
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: 'branding_profiles.profile',
          resourceId: String(profile.id),
          current: profile.updatedAt,
          request: ctx.request,
        })
      } else {
        enforceRecordGoneIsConflict({
          resourceKind: 'branding_profiles.profile',
          resourceId: tenantId,
          request: ctx.request,
        })
      }

      const now = new Date()
      if (!profile) {
        profile = txEm.create(BrandingProfile, {
          id: randomUUID(),
          tenantId,
          productName: null,
          primaryColor: null,
          accentColor: null,
          style: null,
          logoLightAssetId: null,
          logoDarkAssetId: null,
          applyToLogin: true,
          applyToPortal: true,
          isActive: true,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        })
        txEm.persist(profile)
      }

      const previousAssetIds: (string | null)[] = [
        profile.logoLightAssetId ?? null,
        profile.logoDarkAssetId ?? null,
      ]

      let nextLightAssetId: string | null = profile.logoLightAssetId ?? null
      let lightSummary: Pick<BrandingLogoAsset, 'sha256' | 'byteSize' | 'mimeType'> | null = null
      if (decodedLight) {
        const assetId = randomUUID()
        const asset = txEm.create(BrandingLogoAsset, {
          id: assetId,
          tenantId,
          mimeType: decodedLight.mimeType,
          contentBase64: decodedLight.contentBase64,
          sha256: decodedLight.sha256,
          byteSize: decodedLight.byteSize,
          width: decodedLight.width,
          height: decodedLight.height,
          createdAt: now,
        })
        txEm.persist(asset)
        nextLightAssetId = asset.id ?? assetId
        lightSummary = asset
      } else if (input.logoLight === null) {
        nextLightAssetId = null
      } else if (input.logoLightAssetId !== undefined) {
        if (input.logoLightAssetId === null) {
          nextLightAssetId = null
        } else {
          const existingAsset = await loadAssetSummary(txEm, tenantId, input.logoLightAssetId)
          nextLightAssetId = existingAsset ? String(existingAsset.id) : null
          lightSummary = existingAsset
        }
      } else if (nextLightAssetId) {
        lightSummary = await loadAssetSummary(txEm, tenantId, nextLightAssetId)
      }

      let nextDarkAssetId: string | null = profile.logoDarkAssetId ?? null
      let darkSummary: Pick<BrandingLogoAsset, 'sha256' | 'byteSize' | 'mimeType'> | null = null
      if (decodedDark) {
        const assetId = randomUUID()
        const asset = txEm.create(BrandingLogoAsset, {
          id: assetId,
          tenantId,
          mimeType: decodedDark.mimeType,
          contentBase64: decodedDark.contentBase64,
          sha256: decodedDark.sha256,
          byteSize: decodedDark.byteSize,
          width: decodedDark.width,
          height: decodedDark.height,
          createdAt: now,
        })
        txEm.persist(asset)
        nextDarkAssetId = asset.id ?? assetId
        darkSummary = asset
      } else if (input.logoDark === null) {
        nextDarkAssetId = null
      } else if (input.logoDarkAssetId !== undefined) {
        if (input.logoDarkAssetId === null) {
          nextDarkAssetId = null
        } else {
          const existingAsset = await loadAssetSummary(txEm, tenantId, input.logoDarkAssetId)
          nextDarkAssetId = existingAsset ? String(existingAsset.id) : null
          darkSummary = existingAsset
        }
      } else if (nextDarkAssetId) {
        darkSummary = await loadAssetSummary(txEm, tenantId, nextDarkAssetId)
      }

      profile.productName = input.productName && input.productName.trim().length > 0
        ? input.productName.trim()
        : null
      profile.primaryColor = input.primaryColor ?? null
      profile.accentColor = input.accentColor ?? null
      profile.style = derived.style
      profile.logoLightAssetId = nextLightAssetId
      profile.logoDarkAssetId = nextDarkAssetId
      profile.applyToLogin = input.applyToLogin
      profile.applyToPortal = input.applyToPortal
      profile.isActive = true
      profile.deletedAt = null
      profile.updatedAt = now

      await txEm.flush()

      const snapshot = serializeBrandingProfileSnapshot(profile)!
      const serialized = serializeBrandingProfileResponse(profile, {
        light: lightSummary,
        dark: darkSummary,
      })
      const redoInput: SaveBrandingProfileRedoInput = {
        tenantId,
        productName: snapshot.productName,
        primaryColor: snapshot.primaryColor,
        accentColor: snapshot.accentColor,
        ...(input.primaryForeground ? { primaryForeground: input.primaryForeground } : {}),
        ...(input.accentForeground ? { accentForeground: input.accentForeground } : {}),
        logoLightAssetId: snapshot.logoLightAssetId,
        logoDarkAssetId: snapshot.logoDarkAssetId,
        applyToLogin: snapshot.applyToLogin,
        applyToPortal: snapshot.applyToPortal,
      }

      return {
        result: { profile: serialized, snapshot, redoInput },
        previousAssetIds,
      }
    })

    // Post-commit invalidation completes BEFORE emitting events or running best-effort orphan cleanup.
    await emitPostCommitSideEffects(
      ctx,
      tenantId,
      committed.result.snapshot.id,
      'branding_profiles.profile.saved',
      { runAssetCleanup: true, protectAssetIds: committed.previousAssetIds },
    )

    return committed.result
  },
  async buildLog({ result, snapshots }) {
    const before = (snapshots.before as BrandingProfileSnapshot | null | undefined) ?? null
    return {
      actionLabel: 'Save tenant branding profile',
      resourceKind: 'branding_profiles.profile',
      resourceId: result.snapshot.id,
      tenantId: result.snapshot.tenantId,
      organizationId: null,
      snapshotBefore: before,
      snapshotAfter: result.snapshot,
      redoInput: result.redoInput,
      payload: {
        before,
        after: result.snapshot,
        tenantId: result.snapshot.tenantId,
        profileId: result.snapshot.id,
      } satisfies BrandingUndoEnvelope,
    }
  },
  async undo({ logEntry, ctx }) {
    const extracted = extractUndoPayload<BrandingUndoEnvelope>(logEntry)
    const before = extracted?.before ?? (logEntry.snapshotBefore as BrandingProfileSnapshot | null) ?? null
    const after = extracted?.after ?? (logEntry.snapshotAfter as BrandingProfileSnapshot | null) ?? null
    const tenantId = extracted?.tenantId ?? before?.tenantId ?? after?.tenantId ?? logEntry.tenantId ?? null
    if (!tenantId) return

    const em = resolveCommandEm(ctx)
    const restoredId = await withBrandingAssetLock(em, tenantId, async (txEm) => {
      const targetId = before?.id ?? after?.id ?? (typeof logEntry.resourceId === 'string' ? logEntry.resourceId : null)
      const existing = targetId
        ? await findOneWithDecryption(txEm, BrandingProfile, { id: targetId, tenantId }, {}, { tenantId })
        : await findOneWithDecryption(txEm, BrandingProfile, { tenantId, deletedAt: null }, {}, { tenantId })

      if (!before) {
        if (existing) {
          existing.deletedAt = new Date()
          existing.isActive = false
          existing.updatedAt = new Date()
          await txEm.flush()
          return String(existing.id)
        }
        return targetId
      }

      // Soft-delete any conflicting active profile row before restoring `before` so
      // out-of-order undo sequences never violate `branding_profiles_tenant_active_unique`.
      if (before.deletedAt === null) {
        const active = await findOneWithDecryption(
          txEm,
          BrandingProfile,
          { tenantId, deletedAt: null },
          {},
          { tenantId },
        )
        if (active && String(active.id) !== before.id) {
          active.deletedAt = new Date()
          active.isActive = false
          active.updatedAt = new Date()
        }
      }

      if (existing) {
        applySnapshotToProfile(existing, before)
        await txEm.flush()
        return String(existing.id)
      }

      const recreated = txEm.create(BrandingProfile, {
        id: before.id,
        tenantId,
        productName: before.productName,
        primaryColor: before.primaryColor,
        accentColor: before.accentColor,
        style: before.style,
        logoLightAssetId: before.logoLightAssetId,
        logoDarkAssetId: before.logoDarkAssetId,
        applyToLogin: before.applyToLogin,
        applyToPortal: before.applyToPortal,
        isActive: before.isActive,
        deletedAt: before.deletedAt ? new Date(before.deletedAt) : null,
      })
      txEm.persist(recreated)
      await txEm.flush()
      return String(recreated.id)
    })

    await emitPostCommitSideEffects(
      ctx,
      tenantId,
      restoredId,
      before ? 'branding_profiles.profile.saved' : 'branding_profiles.profile.reset',
    )
  },
}

export const resetBrandingProfileCommand: CommandHandler<
  ResetBrandingProfileInput,
  ResetBrandingProfileResult
> = {
  id: 'branding_profiles.profile.reset',
  isUndoable: true,
  replayAuthorization: { features: ['branding_profiles.manage'], tenantWide: true },
  authorizeReplay: authorizeBrandingReplay,
  async prepare(input, ctx) {
    ensureTenantScope(ctx, input.tenantId)
    const em = resolveCommandEm(ctx)
    const existing = await findOneWithDecryption(
      em,
      BrandingProfile,
      { tenantId: input.tenantId, deletedAt: null },
      {},
      { tenantId: input.tenantId },
    )
    return { before: serializeBrandingProfileSnapshot(existing) }
  },
  async execute(input, ctx) {
    const tenantId = input.tenantId
    ensureTenantScope(ctx, tenantId)
    await requireTenantWideWriteAccess({
      container: ctx.container,
      userId: ctx.auth?.sub,
      tenantId,
      features: ['branding_profiles.manage'],
      systemActor: ctx.systemActor === true && !ctx.auth,
    })
    const em = resolveCommandEm(ctx)

    const resetOutcome = await withBrandingAssetLock(em, tenantId, async (txEm) => {
      const existing = await findOneWithDecryption(
        txEm,
        BrandingProfile,
        { tenantId, deletedAt: null },
        {},
        { tenantId },
      )
      if (existing) {
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: 'branding_profiles.profile',
          resourceId: String(existing.id),
          current: existing.updatedAt,
          request: ctx.request,
        })
      } else {
        enforceRecordGoneIsConflict({
          resourceKind: 'branding_profiles.profile',
          resourceId: tenantId,
          request: ctx.request,
        })
        return { profileId: null, previousAssetIds: [] as (string | null)[] }
      }
      const previousAssetIds: (string | null)[] = [
        existing.logoLightAssetId ?? null,
        existing.logoDarkAssetId ?? null,
      ]
      const now = new Date()
      existing.deletedAt = now
      existing.isActive = false
      existing.updatedAt = now
      await txEm.flush()
      return { profileId: String(existing.id), previousAssetIds }
    })

    await emitPostCommitSideEffects(
      ctx,
      tenantId,
      resetOutcome.profileId,
      'branding_profiles.profile.reset',
      { runAssetCleanup: true, protectAssetIds: resetOutcome.previousAssetIds },
    )
    return { ok: true, profileId: resetOutcome.profileId, tenantId }
  },
  async buildLog({ result, snapshots }) {
    const before = (snapshots.before as BrandingProfileSnapshot | null | undefined) ?? null
    if (!before) return { skipLog: true }
    return {
      actionLabel: 'Reset tenant branding profile',
      resourceKind: 'branding_profiles.profile',
      resourceId: before.id,
      tenantId: result.tenantId,
      organizationId: null,
      snapshotBefore: before,
      snapshotAfter: null,
      redoInput: { tenantId: result.tenantId } satisfies ResetBrandingProfileInput,
      payload: {
        before,
        after: null,
        tenantId: result.tenantId,
        profileId: before.id,
      } satisfies BrandingUndoEnvelope,
    }
  },
  async undo({ logEntry, ctx }) {
    const extracted = extractUndoPayload<BrandingUndoEnvelope>(logEntry)
    const before = extracted?.before ?? (logEntry.snapshotBefore as BrandingProfileSnapshot | null) ?? null
    if (!before) return

    const tenantId = before.tenantId
    const em = resolveCommandEm(ctx)

    await withBrandingAssetLock(em, tenantId, async (txEm) => {
      // Soft-delete any conflicting active profile created after reset before restoring the snapshot
      const active = await findOneWithDecryption(
        txEm,
        BrandingProfile,
        { tenantId, deletedAt: null },
        {},
        { tenantId },
      )
      if (active && String(active.id) !== before.id) {
        active.deletedAt = new Date()
        active.isActive = false
        active.updatedAt = new Date()
      }

      const target = await findOneWithDecryption(
        txEm,
        BrandingProfile,
        { id: before.id, tenantId },
        {},
        { tenantId },
      )
      if (target) {
        applySnapshotToProfile(target, { ...before, deletedAt: null, isActive: true })
      } else {
        const recreated = txEm.create(BrandingProfile, {
          id: before.id,
          tenantId,
          productName: before.productName,
          primaryColor: before.primaryColor,
          accentColor: before.accentColor,
          style: before.style,
          logoLightAssetId: before.logoLightAssetId,
          logoDarkAssetId: before.logoDarkAssetId,
          applyToLogin: before.applyToLogin,
          applyToPortal: before.applyToPortal,
          isActive: true,
          deletedAt: null,
        })
        txEm.persist(recreated)
      }
      await txEm.flush()
    })

    await emitPostCommitSideEffects(ctx, tenantId, before.id, 'branding_profiles.profile.saved')
  },
}

registerCommand(saveBrandingProfileCommand)
registerCommand(resetBrandingProfileCommand)
