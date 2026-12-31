import { createCacheService, runWithCacheTenant } from '@open-mercato/cache'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { resolveTenantBranding, type TenantBrandingProvider } from '@open-mercato/shared/lib/branding/tenantBranding'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { BrandingLogoAsset, BrandingProfile } from '../data/entities'
import {
  resetBrandingProfileCommand,
  saveBrandingProfileCommand,
} from '../commands/profile'
import {
  cleanupOrphanedBrandingAssets,
  isActionLogReplayEligible,
} from '../lib/assets'

jest.mock('../events', () => ({
  emitBrandingProfilesEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ASSET_OLD_PROTECTED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ASSET_OLD_EXPIRED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ASSET_OLD_PROFILE_REF = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

describe.each([saveBrandingProfileCommand, resetBrandingProfileCommand])('$id replay authorization', (command) => {
  it('declares tenant-wide replayAuthorization policy', () => {
    expect(command.replayAuthorization).toEqual({
      features: ['branding_profiles.manage'],
      tenantWide: true,
    })
  })

  it.each(['undo', 'redo'] as const)('checks tenant-wide unrestricted branding permission before %s', async (operation) => {
    const em = {}
    const resolveFeatureOrganizationAccessWithEntityManager = jest.fn()
      .mockResolvedValueOnce({ unrestricted: true })
      .mockResolvedValueOnce({ unrestricted: false })
    const ctx: CommandRuntimeContext = {
      container: {
        resolve: (key: string) => key === 'em' ? em : { resolveFeatureOrganizationAccessWithEntityManager },
      } as unknown as AppContainer,
      auth: { sub: 'branding-manager', tenantId: TENANT_A, orgId: null },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }
    const input = {
      tenantId: TENANT_A,
      productName: null,
      primaryColor: null,
      accentColor: null,
      applyToLogin: true,
      applyToPortal: true,
    }
    const replay = { operation, input, ctx, logEntry: { tenantId: TENANT_A } }

    await expect(command.authorizeReplay!(replay)).resolves.toBeUndefined()
    await expect(command.authorizeReplay!(replay)).rejects.toMatchObject({ status: 403 })
    await expect(command.authorizeReplay!({
      ...replay,
      logEntry: { tenantId: TENANT_B },
    })).rejects.toMatchObject({ status: 403 })
    expect(resolveFeatureOrganizationAccessWithEntityManager).toHaveBeenCalledTimes(2)
    expect(resolveFeatureOrganizationAccessWithEntityManager).toHaveBeenLastCalledWith(
      em,
      'branding-manager',
      ['branding_profiles.manage'],
      { tenantId: TENANT_A },
    )
  })
})

function createInMemoryEm() {
  const profiles: BrandingProfile[] = []
  const assets: BrandingLogoAsset[] = []
  let seq = 1
  const nextUuid = () => `00000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`

  const matches = (row: Record<string, any>, where: Record<string, any>): boolean => {
    for (const [k, v] of Object.entries(where)) {
      if (v === undefined) continue
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        if ('$in' in v && Array.isArray(v.$in)) {
          if (!v.$in.includes(row[k])) return false
          continue
        }
        if ('$lt' in v && v.$lt instanceof Date) {
          if (!(row[k] instanceof Date) || row[k].getTime() >= v.$lt.getTime()) return false
          continue
        }
      }
      if (row[k] !== v) return false
    }
    return true
  }

  const em = {
    profiles,
    assets,
    create: (EntityClass: any, data: Record<string, any>) => {
      const instance = Object.assign(new EntityClass(), data)
      return instance
    },
    persist: (entity: any) => {
      if (entity instanceof BrandingProfile && !profiles.includes(entity)) profiles.push(entity)
      if (entity instanceof BrandingLogoAsset && !assets.includes(entity)) assets.push(entity)
    },
    flush: jest.fn(async () => undefined),
    findOne: jest.fn(async (EntityClass: any, where: Record<string, any>) => {
      const table = EntityClass === BrandingProfile ? profiles : EntityClass === BrandingLogoAsset ? assets : []
      return table.find((row) => matches(row as any, where)) ?? null
    }),
    find: jest.fn(async (EntityClass: any, where: Record<string, any>) => {
      const table = EntityClass === BrandingProfile ? profiles : EntityClass === BrandingLogoAsset ? assets : []
      return table.filter((row) => matches(row as any, where))
    }),
    nativeDelete: jest.fn(async (EntityClass: any, where: Record<string, any>) => {
      if (EntityClass !== BrandingLogoAsset) return 0
      const before = assets.length
      for (let i = assets.length - 1; i >= 0; i -= 1) {
        if (matches(assets[i] as any, where)) assets.splice(i, 1)
      }
      return before - assets.length
    }),
  }
  return em
}

describe('branding_profiles/commands/profile', () => {
  it('saves profile with write-once asset, stores only asset IDs (no base64) in logs/redoInput, and invalidates resolver + nav caches for tenant A only', async () => {
    const em = createInMemoryEm()
    const cache = createCacheService({ strategy: 'memory' })
    let providerVersion = 1
    const provider: TenantBrandingProvider = {
      id: 'branding_profiles',
      resolve: jest.fn(async (input) => ({
        productName: `${input.tenantId}-v${providerVersion}`,
      })),
    }

    const rbacService = {
      resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }),
    }
    const container = {
      hasRegistration: (key: string) => ['em', 'cache', 'tenantBrandingProvider', 'rbacService'].includes(key),
      resolve: (key: string) => {
        if (key === 'em') return em
        if (key === 'cache') return cache
        if (key === 'tenantBrandingProvider') return provider
        if (key === 'rbacService') return rbacService
        return null
      },
    } as unknown as AppContainer

    // Warm branding resolver cache and nav sidebar cache for tenant A & tenant B + unrelated tag on tenant A
    await resolveTenantBranding(container, { tenantId: TENANT_A, organizationId: null, surface: 'backend', host: null })
    await resolveTenantBranding(container, { tenantId: TENANT_B, organizationId: null, surface: 'backend', host: null })
    await runWithCacheTenant(TENANT_A, () =>
      cache.set('nav:a', { cached: 'old-nav-a' }, { tags: [`nav:sidebar:tenant:${TENANT_A}`], ttl: 60_000 }),
    )
    await runWithCacheTenant(TENANT_B, () =>
      cache.set('nav:b', { cached: 'old-nav-b' }, { tags: [`nav:sidebar:tenant:${TENANT_B}`], ttl: 60_000 }),
    )
    await runWithCacheTenant(TENANT_A, () =>
      cache.set('unrelated:a', { keep: true }, { tags: [`tenant:${TENANT_A}`], ttl: 60_000 }),
    )

    const ctx = {
      container,
      auth: { sub: 'admin-1', tenantId: TENANT_A, orgId: null, roles: ['admin'] },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    const input = {
      tenantId: TENANT_A,
      productName: 'Acme Commerce',
      primaryColor: '#0C71C6',
      accentColor: '#7C3AED',
      logoLight: TINY_PNG_DATA_URL,
      logoDark: null,
      applyToLogin: true,
      applyToPortal: true,
    }

    const prepared = await saveBrandingProfileCommand.prepare!(input, ctx)
    providerVersion = 2
    const result = await saveBrandingProfileCommand.execute(input, ctx)
    const log = await saveBrandingProfileCommand.buildLog!({
      input,
      result,
      ctx,
      snapshots: { before: prepared?.before },
    })

    // Asset persisted write-once; profile references it by id
    expect(em.assets).toHaveLength(1)
    expect(result.profile.logoLight?.url).toContain(`/api/branding_profiles/logo/${TENANT_A}/light?v=`)
    expect(result.snapshot.logoLightAssetId).toBe(em.assets[0].id)

    // Log snapshots and redoInput carry ONLY asset IDs, never base64 strings
    const serializedLog = JSON.stringify(log)
    expect(serializedLog).not.toContain('data:image/')
    expect(serializedLog).not.toContain('iVBORw0KGgo')
    expect(log?.redoInput).toMatchObject({
      tenantId: TENANT_A,
      productName: 'Acme Commerce',
      logoLightAssetId: em.assets[0].id,
      logoDarkAssetId: null,
    })

    // Tenant A branding & nav caches evicted; tenant B & unrelated tenant A entries preserved
    expect(await runWithCacheTenant(TENANT_A, () => cache.get('nav:a'))).toBeNull()
    expect(await runWithCacheTenant(TENANT_B, () => cache.get('nav:b'))).toEqual({ cached: 'old-nav-b' })
    expect(await runWithCacheTenant(TENANT_A, () => cache.get('unrelated:a'))).toEqual({ keep: true })
    const freshA = await resolveTenantBranding(container, { tenantId: TENANT_A, organizationId: null, surface: 'backend', host: null })
    expect(freshA).toEqual({ productName: `${TENANT_A}-v2` })
    expect(provider.resolve).toHaveBeenCalledTimes(3) // A(v1), B(v1), A(v2) — B stayed cached

    // Undo soft-deletes newly created profile and invalidates cache again
    await runWithCacheTenant(TENANT_A, () =>
      cache.set('nav:a', { cached: 'post-save' }, { tags: [`nav:sidebar:tenant:${TENANT_A}`], ttl: 60_000 }),
    )
    await saveBrandingProfileCommand.undo!({
      input,
      ctx,
      logEntry: {
        id: 'log-1',
        tenantId: TENANT_A,
        resourceId: result.snapshot.id,
        commandPayload: log?.payload,
        snapshotBefore: log?.snapshotBefore,
        snapshotAfter: log?.snapshotAfter,
      },
    })
    expect(em.profiles[0].deletedAt).not.toBeNull()
    expect(await runWithCacheTenant(TENANT_A, () => cache.get('nav:a'))).toBeNull()

    // Redo replays via redoInput (asset IDs only, no base64) and restores the profile
    const redone = await saveBrandingProfileCommand.execute(log!.redoInput as any, ctx)
    expect(redone.snapshot.logoLightAssetId).toBe(em.assets[0].id)
    expect(em.assets).toHaveLength(1) // no duplicate asset created on redo
    expect(redone.profile.logoLight?.url).toContain(`/api/branding_profiles/logo/${TENANT_A}/light?v=`)
  })

  it('rejects org-restricted callers in execute with 403', async () => {
    const em = createInMemoryEm()
    const rbacService = {
      resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: false, filterOrganizationIds: () => [] })),
    }
    const container = {
      hasRegistration: (key: string) => ['em', 'rbacService'].includes(key),
      resolve: (key: string) => (key === 'em' ? em : key === 'rbacService' ? rbacService : null),
    } as unknown as AppContainer
    const ctx = {
      container,
      auth: { sub: 'org-limited-admin', tenantId: TENANT_A, orgId: 'org-1', roles: ['admin'] },
      organizationScope: null,
      selectedOrganizationId: 'org-1',
      organizationIds: ['org-1'],
    }

    await expect(
      saveBrandingProfileCommand.execute(
        {
          tenantId: TENANT_A,
          productName: 'Blocked',
          primaryColor: '#0C71C6',
          accentColor: null,
          applyToLogin: true,
          applyToPortal: true,
        },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 403 })
    await expect(resetBrandingProfileCommand.execute({ tenantId: TENANT_A }, ctx)).rejects.toMatchObject({ status: 403 })
    expect(em.profiles).toHaveLength(0)
  })

  it('rejects failing WCAG contrast with 422 fieldErrors and contrast[]', async () => {
    const em = createInMemoryEm()
    const rbacService = {
      resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }),
    }
    const container = {
      hasRegistration: (key: string) => ['em', 'rbacService'].includes(key),
      resolve: (key: string) => (key === 'em' ? em : key === 'rbacService' ? rbacService : null),
    } as unknown as AppContainer

    const ctx = {
      container,
      auth: { sub: 'admin-1', tenantId: TENANT_A, orgId: null, roles: ['admin'] },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    let caught: unknown
    try {
      await saveBrandingProfileCommand.execute(
        {
          tenantId: TENANT_A,
          productName: 'Bad Contrast',
          primaryColor: '#FFE600',
          accentColor: null,
          primaryForeground: '#FFFFFF',
          applyToLogin: true,
          applyToPortal: true,
        },
        ctx,
      )
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CrudHttpError)
    const httpErr = caught as CrudHttpError
    expect(httpErr.status).toBe(422)
    expect((httpErr.body as any).fieldErrors?.primaryColor).toBeDefined()
    expect(Array.isArray((httpErr.body as any).contrast)).toBe(true)
    expect(em.profiles).toHaveLength(0)
  })

  it('resets and undoes profile while invalidating caches each time', async () => {
    const em = createInMemoryEm()
    const cache = createCacheService({ strategy: 'memory' })
    const rbacService = {
      resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }),
    }
    const container = {
      hasRegistration: (key: string) => ['em', 'cache', 'rbacService'].includes(key),
      resolve: (key: string) => (key === 'em' ? em : key === 'cache' ? cache : key === 'rbacService' ? rbacService : null),
    } as unknown as AppContainer
    const ctx = {
      container,
      auth: { sub: 'admin-1', tenantId: TENANT_A, orgId: null, roles: ['admin'] },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    const saved = await saveBrandingProfileCommand.execute(
      {
        tenantId: TENANT_A,
        productName: 'Acme Reset Test',
        primaryColor: '#0C71C6',
        accentColor: null,
        applyToLogin: true,
        applyToPortal: true,
      },
      ctx,
    )

    const prep = await resetBrandingProfileCommand.prepare!({ tenantId: TENANT_A }, ctx)
    const resetRes = await resetBrandingProfileCommand.execute({ tenantId: TENANT_A }, ctx)
    expect(resetRes).toEqual({ ok: true, profileId: saved.snapshot.id, tenantId: TENANT_A })
    expect(em.profiles[0].deletedAt).not.toBeNull()

    const resetLog = await resetBrandingProfileCommand.buildLog!({
      input: { tenantId: TENANT_A },
      result: resetRes,
      ctx,
      snapshots: { before: prep?.before },
    })

    await runWithCacheTenant(TENANT_A, () =>
      cache.set('nav:a', { cached: 'reset-state' }, { tags: [`nav:sidebar:tenant:${TENANT_A}`], ttl: 60_000 }),
    )

    await resetBrandingProfileCommand.undo!({
      input: { tenantId: TENANT_A },
      ctx,
      logEntry: {
        id: 'log-reset-1',
        tenantId: TENANT_A,
        resourceId: saved.snapshot.id,
        commandPayload: resetLog?.payload,
        snapshotBefore: resetLog?.snapshotBefore,
      },
    })

    expect(em.profiles[0].deletedAt).toBeNull()
    expect(em.profiles[0].productName).toBe('Acme Reset Test')
    expect(await runWithCacheTenant(TENANT_A, () => cache.get('nav:a'))).toBeNull()
  })

  it('does not bypass tenant-wide write access when systemActor: true is combined with ctx.auth', async () => {
    const em = createInMemoryEm()
    const restrictedRbac = {
      resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: false, filterOrganizationIds: () => ['org-1'] })),
    }
    const container = {
      hasRegistration: (key: string) => ['em', 'rbacService'].includes(key),
      resolve: (key: string) => (key === 'em' ? em : key === 'rbacService' ? restrictedRbac : null),
    } as unknown as AppContainer
    const mixedCtx = {
      container,
      auth: { sub: 'org-limited-user', tenantId: TENANT_A, orgId: 'org-1', roles: ['admin'] },
      systemActor: true,
      organizationScope: null,
      selectedOrganizationId: 'org-1',
      organizationIds: ['org-1'],
    }

    await expect(
      saveBrandingProfileCommand.execute(
        {
          tenantId: TENANT_A,
          productName: 'Blocked',
          primaryColor: '#0C71C6',
          accentColor: null,
          applyToLogin: true,
          applyToPortal: true,
        },
        mixedCtx,
      ),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      resetBrandingProfileCommand.execute({ tenantId: TENANT_A }, mixedCtx),
    ).rejects.toMatchObject({ status: 403 })
    expect(restrictedRbac.resolveFeatureOrganizationAccess).toHaveBeenCalledTimes(2)
  })
})

describe('branding_profiles/lib/assets — replay-safe cleanup retention (TC-BRAND-013)', () => {
  it('finds later orphans when protected assets fill the initial candidate window', async () => {
    const candidates = Array.from({ length: 136 }, (_, index) => ({
      id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    }))
    const profiles = Array.from({ length: 64 }, (_, index) => ({
      id: `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      logoLightAssetId: candidates[index * 2].id,
      logoDarkAssetId: candidates[index * 2 + 1].id,
    }))
    const replayProtectedId = candidates[130].id
    const find = jest.fn(async (
      entity: unknown,
      where: { id?: { $gt?: string; $nin?: string[] } },
      options?: { limit?: number },
    ) => {
      if (entity === ActionLog) {
        return [{ executionState: 'undone', snapshotAfter: { logoDarkAssetId: replayProtectedId } }]
      }
      const rows = entity === BrandingLogoAsset ? candidates : profiles
      const afterId = where.id?.$gt
      return rows
        .filter(({ id }) => (!afterId || id > afterId) && !where.id?.$nin?.includes(id))
        .slice(0, options?.limit)
    })
    const nativeDelete = jest.fn()
    const em = { find, nativeDelete } as unknown as Parameters<typeof cleanupOrphanedBrandingAssets>[0]['em']

    const result = await cleanupOrphanedBrandingAssets({ em, tenantId: TENANT_A, history: new ActionLogService(em) })

    const candidateReads = find.mock.calls.filter(([entity]) => entity === BrandingLogoAsset)
    expect(candidateReads).toHaveLength(5)
    expect(candidateReads[4][1]).toMatchObject({
      tenantId: TENANT_A,
      id: { $gt: candidates[127].id, $nin: expect.arrayContaining([replayProtectedId]) },
    })
    expect(candidateReads[4][2]).toMatchObject({ limit: 32 })
    const deletableIds = candidates.slice(128).map(({ id }) => id).filter((id) => id !== replayProtectedId)
    expect(result).toEqual({ deletedIds: deletableIds, retainedIds: candidates.slice(0, 128).map(({ id }) => id), uncertain: false })
    expect(nativeDelete).toHaveBeenCalledWith(BrandingLogoAsset, { tenantId: TENANT_A, id: { $in: deletableIds } })
  })

  it.each([
    { profileCount: 48, complete: true },
    { profileCount: 160, complete: false },
  ])('bounds candidate, profile and delete work ($profileCount profiles)', async ({ profileCount, complete }) => {
    const candidates = Array.from({ length: 160 }, (_, index) => ({
      id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    }))
    const replayProtectedId = candidates[0].id
    const profileProtectedId = candidates[40].id
    const profiles = Array.from({ length: profileCount }, (_, index) => ({
      id: `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      logoLightAssetId: index === profileCount - 1 ? profileProtectedId : null,
      logoDarkAssetId: null,
    }))
    const find = jest.fn(async (
      entity: unknown,
      where: { id?: { $gt: string } },
      options?: { limit?: number },
    ) => {
      if (entity === ActionLog) {
        return [{ executionState: 'undone', snapshotAfter: { logoDarkAssetId: replayProtectedId } }]
      }
      const rows = entity === BrandingLogoAsset ? candidates : profiles
      const afterId = where.id?.$gt
      return rows.filter((row) => !afterId || row.id > afterId).slice(0, options?.limit)
    })
    const nativeDelete = jest.fn()
    const em = { find, nativeDelete } as unknown as Parameters<typeof cleanupOrphanedBrandingAssets>[0]['em']

    const result = await cleanupOrphanedBrandingAssets({ em, tenantId: TENANT_A, history: new ActionLogService(em) })

    const candidateReads = find.mock.calls.filter(([entity]) => entity === BrandingLogoAsset)
    const profileReads = find.mock.calls.filter(([entity]) => entity === BrandingProfile)
    expect(candidateReads).toHaveLength(4)
    expect(profileReads).toHaveLength(complete ? 2 : 4)
    expect(candidateReads[1][1]).toMatchObject({ tenantId: TENANT_A, id: { $gt: candidates[31].id } })
    expect(profileReads[1][1]).toEqual({ tenantId: TENANT_A, id: { $gt: profiles[31].id } })
    for (const [, , options] of [...candidateReads, ...profileReads]) {
      expect(options).toMatchObject({ limit: 32, orderBy: { id: 'asc' }, disableIdentityMap: true })
    }

    const scannedCandidateIds = candidates.slice(0, 128).map(({ id }) => id)
    if (complete) {
      const deletableIds = scannedCandidateIds.filter((id) => id !== replayProtectedId && id !== profileProtectedId)
      expect(result).toEqual({ deletedIds: deletableIds, retainedIds: [replayProtectedId, profileProtectedId], uncertain: false })
      expect(nativeDelete).toHaveBeenCalledTimes(1)
      expect(nativeDelete).toHaveBeenCalledWith(BrandingLogoAsset, { tenantId: TENANT_A, id: { $in: deletableIds } })
    } else {
      expect(result).toEqual({ deletedIds: [], retainedIds: scannedCandidateIds, uncertain: true })
      expect(nativeDelete).not.toHaveBeenCalled()
    }
  })

  it.each([
    { entryCount: 48, complete: true },
    { entryCount: 160, complete: false },
  ])('inspects replay history in bounded batches ($entryCount entries)', async ({ entryCount, complete }) => {
    const replayLogs = Array.from({ length: entryCount }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      commandId: 'branding_profiles.profile.save',
      executionState: 'undone',
      snapshotBefore: index === entryCount - 1 ? { logoLightAssetId: ASSET_OLD_PROTECTED } : null,
    }))
    const find = jest.fn(async (
      entity: unknown,
      where: { id?: { $gt: string } },
      options?: { limit?: number },
    ) => {
      if (entity === BrandingLogoAsset) return [{ id: ASSET_OLD_PROTECTED }, { id: ASSET_OLD_EXPIRED }]
      if (entity !== ActionLog) return []
      const afterId = where.id?.$gt
      return replayLogs.filter((log) => !afterId || log.id > afterId).slice(0, options?.limit)
    })
    const nativeDelete = jest.fn()
    const em = { find, nativeDelete } as unknown as Parameters<typeof cleanupOrphanedBrandingAssets>[0]['em']

    const result = await cleanupOrphanedBrandingAssets({
      em,
      tenantId: TENANT_A,
      history: new ActionLogService({} as typeof em),
    })

    const pages = find.mock.calls.filter(([entity]) => entity === ActionLog)
    expect(pages.length).toBeGreaterThan(1)
    expect(pages[1][1].id?.$gt).toEqual(expect.any(String))
    expect(result).toEqual({
      deletedIds: complete ? [ASSET_OLD_EXPIRED] : [],
      retainedIds: complete ? [ASSET_OLD_PROTECTED] : [ASSET_OLD_PROTECTED, ASSET_OLD_EXPIRED],
      uncertain: !complete,
    })
    if (complete) {
      expect(nativeDelete).toHaveBeenCalledWith(BrandingLogoAsset, {
        tenantId: TENANT_A,
        id: { $in: [ASSET_OLD_EXPIRED] },
      })
    } else {
      expect(nativeDelete).not.toHaveBeenCalled()
    }
  })

  it('recognizes exact ActionLog replay eligibility states', () => {
    expect(isActionLogReplayEligible({ executionState: 'done', undoToken: 'tok', deletedAt: null })).toBe(true)
    expect(isActionLogReplayEligible({ executionState: 'undoing', undoToken: 'tok', deletedAt: null })).toBe(true)
    expect(isActionLogReplayEligible({ executionState: 'undone', undoToken: null, deletedAt: null })).toBe(true)
    expect(isActionLogReplayEligible({ executionState: 'redoing', undoToken: null, deletedAt: null })).toBe(true)
    expect(isActionLogReplayEligible({ executionState: 'done', undoToken: null, deletedAt: null })).toBe(false)
    expect(isActionLogReplayEligible({ executionState: 'redone', undoToken: null, deletedAt: null })).toBe(false)
    expect(isActionLogReplayEligible({ executionState: 'failed', undoToken: 'tok', deletedAt: null })).toBe(false)
    expect(isActionLogReplayEligible({ executionState: 'done', undoToken: 'tok', deletedAt: new Date() })).toBe(false)
  })

  it.each(['done', 'redoing'] as const)('retains aged assets referenced by profiles or %s replay snapshots', async (executionState) => {
    const oldDate = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000) // > 1 year old
    const deletedIds: string[] = []
    const mockEm = {
      find: jest.fn(async (EntityClass: unknown, _where?: unknown, _options?: unknown) => {
        if (EntityClass === BrandingLogoAsset) {
          return [
            { id: ASSET_OLD_PROTECTED, tenantId: TENANT_A, createdAt: oldDate },
            { id: ASSET_OLD_EXPIRED, tenantId: TENANT_A, createdAt: oldDate },
            { id: ASSET_OLD_PROFILE_REF, tenantId: TENANT_A, createdAt: oldDate },
          ]
        }
        if (EntityClass === BrandingProfile) {
          // Soft-deleted profile still references ASSET_OLD_PROFILE_REF
          return [{ logoLightAssetId: ASSET_OLD_PROFILE_REF, logoDarkAssetId: null }]
        }
        if (EntityClass === ActionLog) {
          return [
            // Fresh replayable snapshot protecting a year-old replaced logo
            {
              id: 'log-replayable',
              executionState,
              undoToken: executionState === 'done' ? 'undo-123' : null,
              deletedAt: null,
              snapshotBefore: { logoLightAssetId: ASSET_OLD_PROTECTED },
              snapshotAfter: null,
              commandPayload: null,
            },
            // Non-replayable redone log referencing ASSET_OLD_EXPIRED (must NOT protect it)
            {
              id: 'log-redone',
              executionState: 'redone',
              undoToken: null,
              deletedAt: null,
              snapshotBefore: { logoLightAssetId: ASSET_OLD_EXPIRED },
              snapshotAfter: null,
              commandPayload: null,
            },
          ]
        }
        return []
      }),
      nativeDelete: jest.fn(async (_EntityClass: any, where: any) => {
        deletedIds.push(...(where.id?.$in ?? []))
        return deletedIds.length
      }),
    }
    const em = mockEm as unknown as Parameters<typeof cleanupOrphanedBrandingAssets>[0]['em']

    const res = await cleanupOrphanedBrandingAssets({
      em,
      tenantId: TENANT_A,
      history: new ActionLogService(em),
    })
    expect(res.uncertain).toBe(false)
    expect(res.deletedIds).toEqual([ASSET_OLD_EXPIRED])
    expect(res.retainedIds).toEqual([ASSET_OLD_PROTECTED, ASSET_OLD_PROFILE_REF])
    expect(deletedIds).toEqual([ASSET_OLD_EXPIRED])
    // ActionLog query MUST filter by unencrypted resourceKind, never encrypted commandId
    const actionLogCall = mockEm.find.mock.calls.find(([entity]) => entity === ActionLog)
    expect(actionLogCall?.[1]).toMatchObject({
      tenantId: TENANT_A,
      resourceKind: 'branding_profiles.profile',
      deletedAt: null,
      $or: [
        { executionState: { $in: ['undoing', 'undone', 'redoing'] } },
        { executionState: 'done', undoToken: { $ne: null } },
      ],
    })
    expect(actionLogCall?.[1]).not.toHaveProperty('commandId')
    expect(actionLogCall?.[2]).toMatchObject({
      limit: 32,
      orderBy: { id: 'asc' },
      disableIdentityMap: true,
    })
  })

  it('triggers best-effort post-commit cleanup on save while preserving the just-replaced aged logo', async () => {
    const em = createInMemoryEm()
    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000)
    const orphanAsset = em.create(BrandingLogoAsset, {
      id: ASSET_OLD_EXPIRED,
      tenantId: TENANT_A,
      mimeType: 'image/png',
      contentBase64: 'AAAA',
      sha256: '0'.repeat(64),
      byteSize: 3,
      width: 1,
      height: 1,
      createdAt: oldDate,
    })
    em.persist(orphanAsset)

    const history = new ActionLogService(em as unknown as Parameters<typeof cleanupOrphanedBrandingAssets>[0]['em'])
    const rbacService = {
      resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }),
    }
    const registrations = { em, actionLogService: history, rbacService }
    const container = {
      hasRegistration: (key: string) => Object.hasOwn(registrations, key),
      resolve: (key: keyof typeof registrations) => registrations[key],
    } as unknown as AppContainer
    const ctx = {
      container,
      auth: { sub: 'admin-1', tenantId: TENANT_A, orgId: null, roles: ['admin'] },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    const first = await saveBrandingProfileCommand.execute(
      {
        tenantId: TENANT_A,
        productName: 'Save 1',
        primaryColor: '#0C71C6',
        accentColor: null,
        logoLight: TINY_PNG_DATA_URL,
        applyToLogin: true,
        applyToPortal: true,
      },
      ctx,
    )
    const firstLogoId = first.snapshot.logoLightAssetId!
    // Orphan was deleted by post-commit cleanup
    expect(em.assets.some((a) => a.id === ASSET_OLD_EXPIRED)).toBe(false)

    // Age Logo 1 > 30 days and add another aged unreferenced orphan
    const firstAsset = em.assets.find((a) => a.id === firstLogoId)!
    firstAsset.createdAt = oldDate
    em.persist(
      em.create(BrandingLogoAsset, {
        id: ASSET_OLD_PROTECTED,
        tenantId: TENANT_A,
        mimeType: 'image/png',
        contentBase64: 'BBBB',
        sha256: '1'.repeat(64),
        byteSize: 3,
        width: 1,
        height: 1,
        createdAt: oldDate,
      }),
    )

    // Save Logo 2 → unreferenced orphan is deleted, while just-replaced Logo 1 is protected before ActionLog is written
    await saveBrandingProfileCommand.execute(
      {
        tenantId: TENANT_A,
        productName: 'Save 2',
        primaryColor: '#0C71C6',
        accentColor: null,
        logoLight: TINY_PNG_DATA_URL,
        applyToLogin: true,
        applyToPortal: true,
      },
      ctx,
    )
    expect(em.assets.some((a) => a.id === ASSET_OLD_PROTECTED)).toBe(false)
    expect(em.assets.some((a) => a.id === firstLogoId)).toBe(true)
  })

  it('retains all assets conservatively when ActionLog history cannot be read or contains encrypted payloads', async () => {
    const oldDate = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000)

    const errorEm = {
      find: jest.fn(async (EntityClass: any) => {
        if (EntityClass === BrandingLogoAsset) return [{ id: ASSET_OLD_EXPIRED, tenantId: TENANT_A, createdAt: oldDate }]
        if (EntityClass === BrandingProfile) return []
        if (EntityClass === ActionLog) throw new Error('audit_logs unavailable')
        return []
      }),
      nativeDelete: jest.fn(),
    } as any
    const unavailableResult = await cleanupOrphanedBrandingAssets({ em: errorEm, tenantId: TENANT_A })
    expect(unavailableResult).toEqual({ deletedIds: [], retainedIds: [ASSET_OLD_EXPIRED], uncertain: true })
    expect(errorEm.nativeDelete).not.toHaveBeenCalled()

    const errRes = await cleanupOrphanedBrandingAssets({
      em: errorEm,
      tenantId: TENANT_A,
      history: new ActionLogService(errorEm),
    })
    expect(errRes).toEqual({ deletedIds: [], retainedIds: [ASSET_OLD_EXPIRED], uncertain: true })
    expect(errorEm.nativeDelete).not.toHaveBeenCalled()

    const encryptedEm = {
      find: jest.fn(async (EntityClass: any) => {
        if (EntityClass === BrandingLogoAsset) return [{ id: ASSET_OLD_EXPIRED, tenantId: TENANT_A, createdAt: oldDate }]
        if (EntityClass === BrandingProfile) return []
        if (EntityClass === ActionLog) {
          return [{
            id: 'log-enc',
            executionState: 'done',
            undoToken: 'tok-1',
            deletedAt: null,
            snapshotBefore: 'iv:cipher:tag:v1',
          }]
        }
        return []
      }),
      nativeDelete: jest.fn(),
    } as any
    const encRes = await cleanupOrphanedBrandingAssets({
      em: encryptedEm,
      tenantId: TENANT_A,
      history: new ActionLogService(encryptedEm),
    })
    expect(encRes).toEqual({ deletedIds: [], retainedIds: [ASSET_OLD_EXPIRED], uncertain: true })
    expect(encryptedEm.nativeDelete).not.toHaveBeenCalled()

    const encryptedCmdIdEm = {
      find: jest.fn(async (EntityClass: any) => {
        if (EntityClass === BrandingLogoAsset) return [{ id: ASSET_OLD_EXPIRED, tenantId: TENANT_A, createdAt: oldDate }]
        if (EntityClass === BrandingProfile) return []
        if (EntityClass === ActionLog) {
          return [{
            id: 'log-enc-cmd',
            commandId: 'iv:cipher:tag:v1',
            executionState: 'done',
            undoToken: 'tok-2',
            deletedAt: null,
            snapshotBefore: null,
          }]
        }
        return []
      }),
      nativeDelete: jest.fn(),
    } as any
    const encCmdRes = await cleanupOrphanedBrandingAssets({
      em: encryptedCmdIdEm,
      tenantId: TENANT_A,
      history: new ActionLogService(encryptedCmdIdEm),
    })
    expect(encCmdRes).toEqual({ deletedIds: [], retainedIds: [ASSET_OLD_EXPIRED], uncertain: true })
    expect(encryptedCmdIdEm.nativeDelete).not.toHaveBeenCalled()
  })

  it('rejects cross-tenant save and reset commands before checking tenant-wide access', async () => {
    const saveHandler = saveBrandingProfileCommand
    const resetHandler = resetBrandingProfileCommand
    const resolveFeatureOrganizationAccess = jest.fn().mockResolvedValue({
      unrestricted: false,
      filterOrganizationIds: () => [],
    })
    const resolve = jest.fn((token: string) => {
      if (token === 'em') return { findOne: jest.fn().mockResolvedValue(null) }
      if (token === 'rbacService') {
        return { resolveFeatureOrganizationAccess }
      }
      throw new Error(`Unexpected token: ${token}`)
    })
    const crossTenantCtx = {
      container: { resolve },
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: null, isSuperAdmin: false },
      organizationScope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
      selectedOrganizationId: null,
      organizationIds: null,
    } as unknown as CommandRuntimeContext

    await expect(
      saveHandler.execute(
        {
          tenantId: TENANT_B,
          productName: null,
          primaryColor: '#112233',
          accentColor: null,
          applyToLogin: true,
          applyToPortal: true,
        },
        crossTenantCtx,
      ),
    ).rejects.toMatchObject({ status: 404 })
    await expect(
      resetHandler.execute({ tenantId: TENANT_B }, crossTenantCtx),
    ).rejects.toMatchObject({ status: 404 })
    expect(resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
  })
})
