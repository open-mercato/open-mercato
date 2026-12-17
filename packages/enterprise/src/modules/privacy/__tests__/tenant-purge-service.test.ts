/** @jest-environment node */

import crypto from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { PrivacyGovernanceOperation, PrivacyGovernancePlan } from '../data/entities'
import { resolvePrivacyTenantPurgeAccess } from '../lib/access'
import { PRIVACY_TENANT_PURGE_FEATURE } from '../lib/constants'
import { createPrivacyTenantPurgeInterlock } from '../lib/tenantPurgeInterlock'
import {
  buildTenantPurgeConfirmationPhrase,
  createPrivacyTenantPurgeService,
  type SearchServiceLike,
  type StorageDriverFactoryLike,
} from '../lib/tenantPurgeService'
import type {
  LiveDatabaseInventoryInspection,
  TenantPurgeStaticInventory,
} from '../lib/tenantPurgeInventory'
import type { DataExitSubjectActor } from '../../../lib/data-exit-subject-contract'

const TENANT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TENANT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ORG_ACTIVE = '11111111-1111-4111-8111-111111111111'
const ORG_ARCHIVED = '22222222-2222-4222-8222-222222222222'
const SUPER_USER_ID = '99999999-9999-4999-8999-999999999999'

type TenantRow = {
  id: string
  deletedAt: Date | null
}

type AttachmentRow = {
  id: string
  tenantId: string
  organizationId: string
  partitionCode: string
  storagePath: string
  storageDriver: string
}

function makeSuperActor(overrides: Partial<DataExitSubjectActor> = {}): DataExitSubjectActor {
  return {
    userId: SUPER_USER_ID,
    tenantId: TENANT_B,
    organizationId: null,
    isSuperAdmin: true,
    features: ['*'],
    allowedOrganizationIds: null,
    isApiKey: false,
    ...overrides,
  }
}

function makeMinimalStaticInventory(extraUnmapped = false): TenantPurgeStaticInventory {
  const tables = new Map([
    ['attachments', { table: 'attachments', moduleId: 'attachments', kind: 'tenant_column' as const }],
    ['customer_entities', { table: 'customer_entities', moduleId: 'customers', kind: 'tenant_column' as const }],
    ['organizations', { table: 'organizations', moduleId: 'directory', kind: 'tenant_column' as const }],
    ['tenants', { table: 'tenants', moduleId: 'directory', kind: 'tenant_root' as const }],
    [
      'privacy_governance_operations',
      { table: 'privacy_governance_operations', moduleId: 'privacy', kind: 'retained_evidence' as const },
    ],
  ])
  return {
    tables,
    deletionOrder: [
      tables.get('attachments')!,
      tables.get('customer_entities')!,
      tables.get('organizations')!,
      tables.get('tenants')!,
    ],
    retainedEvidenceTables: ['privacy_governance_operations'],
    globalTables: ['feature_toggles'],
    unmappedTables: extraUnmapped
      ? [{ table: 'orphan_unmapped', moduleId: 'custom', reason: 'Unmapped snapshot table' }]
      : [],
    snapshotRoots: [],
  }
}

function makeInMemoryHarness(options: {
  tenants?: TenantRow[]
  orgs?: Array<{ id: string; tenantId: string; deletedAt?: Date | null }>
  attachments?: AttachmentRow[]
  customers?: Array<{ id: string; tenantId: string }>
  outsideRows?: Array<{ id: string; tenantId: string }>
  extraUnmapped?: boolean
  unmappedLiveTable?: boolean
  failingPaths?: Set<string>
  failSearch?: boolean
  externalHandler?: { pruneExpired: jest.Mock }
  externalModules?: Array<{ id: string; privacy: unknown }>
} = {}) {
  const plans = new Map<string, PrivacyGovernancePlan>()
  const ops = new Map<string, PrivacyGovernanceOperation>()
  const tenants = new Map<string, TenantRow>(
    (options.tenants ?? [
      { id: TENANT_A, deletedAt: new Date('2026-12-10T10:00:00.000Z') },
      { id: TENANT_B, deletedAt: null },
    ]).map((t) => [t.id, { ...t }]),
  )
  let orgs = [...(options.orgs ?? [
    { id: ORG_ACTIVE, tenantId: TENANT_A, deletedAt: null },
    { id: ORG_ARCHIVED, tenantId: TENANT_A, deletedAt: new Date('2026-12-09T00:00:00.000Z') },
  ])]
  let attachments = [...(options.attachments ?? [])]
  let customers = [...(options.customers ?? [{ id: crypto.randomUUID(), tenantId: TENANT_A }])]
  let outsideRows = [...(options.outsideRows ?? [])]
  const deletedStoragePaths: string[] = []
  const failingPaths = options.failingPaths ?? new Set<string>()
  const actionLogs: Array<Record<string, unknown>> = []
  const enqueuedJobs: Array<Record<string, unknown>> = []
  let now = new Date('2026-12-14T12:00:00.000Z')

  function matchWhere<T extends Record<string, unknown>>(row: T, where: Record<string, unknown>): boolean {
    for (const [key, val] of Object.entries(where)) {
      if (key === '$or' && Array.isArray(val)) {
        if (!val.some((branch) => matchWhere(row, branch as Record<string, unknown>))) return false
        continue
      }
      const actual = row[key]
      if (val && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Date)) {
        const cond = val as Record<string, unknown>
        if ('$in' in cond && Array.isArray(cond.$in)) {
          if (!cond.$in.includes(actual)) return false
        }
        if ('$lte' in cond && cond.$lte instanceof Date) {
          if (!(actual instanceof Date) || actual.getTime() > cond.$lte.getTime()) return false
        }
        continue
      }
      if (actual !== val) return false
    }
    return true
  }

  const executeSql = async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase()

    if (normalized.startsWith('select pg_advisory_xact_lock')) {
      return []
    }
    if (normalized.startsWith('select id, deleted_at as "deletedat" from only public.tenants where id = ?')) {
      const row = tenants.get(String(params[0]))
      return row ? [{ id: row.id, deletedAt: row.deletedAt }] : []
    }
    if (normalized.startsWith('select id from only public.organizations where tenant_id = ?')) {
      return orgs.filter((o) => o.tenantId === String(params[0])).map((o) => ({ id: o.id }))
    }
    if (normalized.includes('from only public.attachments where tenant_id = ? group by partition_code')) {
      const grouped = new Map<string, { partitionCode: string; organizationId: string; storageDriver: string; cnt: number }>()
      for (const att of attachments.filter((a) => a.tenantId === String(params[0]))) {
        const key = `${att.partitionCode}\0${att.organizationId}\0${att.storageDriver}`
        const existing = grouped.get(key)
        if (existing) existing.cnt += 1
        else grouped.set(key, { partitionCode: att.partitionCode, organizationId: att.organizationId, storageDriver: att.storageDriver, cnt: 1 })
      }
      return Array.from(grouped.values())
    }
    if (normalized.includes('select id, partition_code as "partitioncode", storage_path as "storagepath"')) {
      const tenantId = String(params[0])
      const afterId = params.length === 3 ? String(params[1]) : null
      return attachments
        .filter((a) => a.tenantId === tenantId && (!afterId || a.id > afterId))
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((a) => ({
          id: a.id,
          partitionCode: a.partitionCode,
          storagePath: a.storagePath,
          storageDriver: a.storageDriver,
          organizationId: a.organizationId,
        }))
    }
    if (normalized.startsWith('select 1 as hit from only public.attachments where partition_code = ?')) {
      const [partitionCode, storagePath, tenantId] = params
      const found = attachments.some(
        (a) => a.partitionCode === partitionCode && a.storagePath === storagePath && a.tenantId !== tenantId,
      )
      return found ? [{ hit: 1 }] : []
    }
    if (normalized.startsWith('delete from only public.attachments where id = ? and tenant_id = ?')) {
      const [id, tenantId] = params
      attachments = attachments.filter((a) => !(a.id === id && a.tenantId === tenantId))
      return []
    }
    if (normalized.startsWith('select count(*)::int as cnt from only public."attachments"')) {
      return [{ cnt: attachments.filter((a) => a.tenantId === String(params[0])).length }]
    }
    if (normalized.startsWith('select count(*)::int as cnt from only public."customer_entities"')) {
      return [{ cnt: customers.filter((c) => c.tenantId === String(params[0])).length }]
    }
    if (normalized.startsWith('select count(*)::int as cnt from only public."organizations"')) {
      return [{ cnt: orgs.filter((o) => o.tenantId === String(params[0])).length }]
    }
    if (normalized.startsWith('select count(*)::int as cnt from only public."tenants"')) {
      return [{ cnt: tenants.has(String(params[0])) ? 1 : 0 }]
    }
    if (normalized.startsWith('select count(*)::int as cnt from only public."vector_search"')) {
      return [{ cnt: outsideRows.filter((r) => r.tenantId === String(params[0])).length }]
    }
    if (normalized.includes('delete from only public."attachments" using batch')) {
      const tenantId = String(params[0])
      const before = attachments.length
      attachments = attachments.filter((a) => a.tenantId !== tenantId)
      return [{ cnt: before - attachments.length }]
    }
    if (normalized.includes('delete from only public."customer_entities" using batch')) {
      const tenantId = String(params[0])
      const before = customers.length
      customers = customers.filter((c) => c.tenantId !== tenantId)
      return [{ cnt: before - customers.length }]
    }
    if (normalized.includes('delete from only public."organizations" using batch')) {
      const tenantId = String(params[0])
      const before = orgs.length
      orgs = orgs.filter((o) => o.tenantId !== tenantId)
      return [{ cnt: before - orgs.length }]
    }
    if (normalized.includes('delete from only public."vector_search" using batch')) {
      const tenantId = String(params[0])
      const before = outsideRows.length
      outsideRows = outsideRows.filter((r) => r.tenantId !== tenantId)
      return [{ cnt: before - outsideRows.length }]
    }
    if (normalized.includes('delete from only public.tenants where id = ? and deleted_at is not null')) {
      const tenantId = String(params[0])
      const row = tenants.get(tenantId)
      if (row && row.deletedAt) {
        tenants.delete(tenantId)
        return [{ cnt: 1 }]
      }
      return [{ cnt: 0 }]
    }
    return []
  }

  const em = {
    fork: () => em,
    transactional: async <T>(fn: (tx: EntityManager) => Promise<T>) => fn(em as unknown as EntityManager),
    execute: executeSql,
    getConnection: () => ({ execute: executeSql }),
    getRepository: (entity: unknown) => {
      if (entity === PrivacyGovernancePlan) {
        return {
          create: (data: Record<string, unknown>) => Object.assign(new PrivacyGovernancePlan(), data),
          findOne: async (where: Record<string, unknown>) =>
            Array.from(plans.values()).find((p) => matchWhere(p as unknown as Record<string, unknown>, where)) ?? null,
          find: async (where: Record<string, unknown>) =>
            Array.from(plans.values()).filter((p) => matchWhere(p as unknown as Record<string, unknown>, where)),
        }
      }
      if (entity === PrivacyGovernanceOperation) {
        return {
          create: (data: Record<string, unknown>) => Object.assign(new PrivacyGovernanceOperation(), data),
          findOne: async (where: Record<string, unknown>) =>
            Array.from(ops.values()).find((o) => matchWhere(o as unknown as Record<string, unknown>, where)) ?? null,
          find: async (where: Record<string, unknown>) =>
            Array.from(ops.values()).filter((o) => matchWhere(o as unknown as Record<string, unknown>, where)),
        }
      }
      throw new Error(`Unexpected repo: ${String(entity)}`)
    },
    persist: (entity: unknown) => {
      if (entity instanceof PrivacyGovernancePlan) plans.set(entity.id, entity)
      if (entity instanceof PrivacyGovernanceOperation) ops.set(entity.id, entity)
    },
    flush: async () => {},
  } as unknown as EntityManager

  const storageDriverFactory: StorageDriverFactoryLike = {
    resolveForPartition: async () => ({
      deleteStrict: async (_partitionCode: string, storagePath: string) => {
        if (failingPaths.has(storagePath)) {
          throw new Error(`Simulated storage outage for ${storagePath}`)
        }
        deletedStoragePaths.push(storagePath)
      },
      delete: async () => {},
    }),
  }

  const clearIndexMock = jest.fn(async () => {
    if (options.failSearch) throw new Error('Meilisearch down')
  })
  const searchService: SearchServiceLike = {
    purge: jest.fn(async () => {
      if (options.failSearch) throw new Error('Search purge failed')
    }),
    getRegisteredStrategies: () => ['tokens', 'fulltext'],
    isStrategyAvailable: async (id: string) => (id === 'fulltext' ? !options.failSearch : true),
    getStrategy: (id: string) => (id === 'fulltext' ? { clearIndex: clearIndexMock } : undefined),
  }

  const services = new Map<string, unknown>([
    ['em', em],
    ['storageDriverFactory', storageDriverFactory],
    ['searchService', searchService],
    ['searchIndexer', { getAllEntityConfigs: () => [{ entityId: 'customers:customer_entity', enabled: true }] }],
    ['actionLogService', { log: async (entry: Record<string, unknown>) => { actionLogs.push(entry) } }],
  ])
  if (options.externalHandler) {
    services.set('agentOrchestratorPrivacyHandler', options.externalHandler)
  }

  const container = {
    hasRegistration: (name: string) => services.has(name),
    resolve: (name: string) => services.get(name),
  } as unknown as AwilixContainer

  const liveInspection = async (): Promise<LiveDatabaseInventoryInspection> => ({
    liveTableSet: new Set(['attachments', 'customer_entities', 'organizations', 'tenants', 'vector_search']),
    liveTableColumns: new Map(),
    outsideInventoryTables: outsideRows.length > 0
      ? [{ table: 'vector_search', moduleId: 'outside_inventory', kind: 'outside_inventory' }]
      : [],
    unmappedLiveTables: options.unmappedLiveTable
      ? [{ table: 'rogue_table', reason: 'Live database table is outside module snapshots and has no tenant_id column.' }]
      : [],
  })

  const service = createPrivacyTenantPurgeService({
    container,
    em,
    enqueueJob: async (payload) => { enqueuedJobs.push(payload as Record<string, unknown>) },
    now: () => now,
    loadStaticInventory: () => makeMinimalStaticInventory(options.extraUnmapped),
    inspectLiveInventory: liveInspection,
    getModules: () => (options.externalModules as never) ?? [],
    clearThumbnailCache: async () => {},
  })

  return {
    service,
    container,
    em,
    plans,
    ops,
    tenants,
    getOrgs: () => orgs,
    getAttachments: () => attachments,
    getCustomers: () => customers,
    getOutsideRows: () => outsideRows,
    deletedStoragePaths,
    failingPaths,
    actionLogs,
    enqueuedJobs,
    searchService,
    clearIndexMock,
    advanceTimeMs: (ms: number) => {
      now = new Date(now.getTime() + ms)
    },
  }
}

describe('PrivacyTenantPurgeService & access guard', () => {
  it('enforces installation superadmin + installation privacy.tenant_purge grant + all orgs including archived', async () => {
    const mockEm = {
      fork: () => ({
        getConnection: () => ({
          execute: async () => [
            { id: ORG_ACTIVE, ancestorIds: [] },
            { id: ORG_ARCHIVED, ancestorIds: [] },
          ],
        }),
      }),
    }

    const makeContainer = (rbac: unknown) =>
      ({
        hasRegistration: (k: string) => k === 'em' || k === 'rbacService',
        resolve: (k: string) => (k === 'em' ? mockEm : rbac),
      }) as unknown as AwilixContainer

    // Unauthenticated
    expect(await resolvePrivacyTenantPurgeAccess(null, { targetTenantId: TENANT_A })).toMatchObject({
      ok: false,
      status: 401,
    })

    // API key rejected even if superadmin
    expect(
      await resolvePrivacyTenantPurgeAccess(
        { sub: SUPER_USER_ID, tenantId: TENANT_B, orgId: null, isApiKey: true },
        { targetTenantId: TENANT_A, container: makeContainer({ loadAcl: async () => ({ isSuperAdmin: true, features: ['*'], organizations: null }) }) },
      ),
    ).toMatchObject({ ok: false, status: 403, code: 'scope_forbidden' })

    // Non-superadmin tenant admin with privacy.tenant_purge rejected
    expect(
      await resolvePrivacyTenantPurgeAccess(
        { sub: SUPER_USER_ID, tenantId: TENANT_A, orgId: null, isApiKey: false },
        {
          targetTenantId: TENANT_A,
          container: makeContainer({
            loadAcl: async () => ({ isSuperAdmin: false, features: [PRIVACY_TENANT_PURGE_FEATURE], organizations: null }),
          }),
        },
      ),
    ).toMatchObject({ ok: false, status: 403, code: 'forbidden' })

    // Superadmin without privacy.tenant_purge feature rejected (no unrestricted bypass!)
    expect(
      await resolvePrivacyTenantPurgeAccess(
        { sub: SUPER_USER_ID, tenantId: TENANT_B, orgId: null, isApiKey: false },
        {
          targetTenantId: TENANT_A,
          container: makeContainer({
            loadAcl: async () => ({ isSuperAdmin: true, features: ['directory.*'], organizations: null }),
          }),
        },
      ),
    ).toMatchObject({ ok: false, status: 403, code: 'forbidden' })

    // Superadmin missing access to archived org of target tenant rejected
    expect(
      await resolvePrivacyTenantPurgeAccess(
        { sub: SUPER_USER_ID, tenantId: TENANT_B, orgId: null, isApiKey: false },
        {
          targetTenantId: TENANT_A,
          container: makeContainer({
            loadAcl: async () => ({ isSuperAdmin: true, features: ['*'], organizations: null }),
            resolveFeatureOrganizationAccess: async () => ({
              unrestricted: true,
              filterOrganizationIds: () => [ORG_ACTIVE], // misses ORG_ARCHIVED!
            }),
          }),
        },
      ),
    ).toMatchObject({ ok: false, status: 403, code: 'scope_forbidden' })

    // Full installation superadmin with all orgs (including archived) allowed
    expect(
      await resolvePrivacyTenantPurgeAccess(
        { sub: SUPER_USER_ID, tenantId: TENANT_B, orgId: null, isApiKey: false },
        {
          targetTenantId: TENANT_A,
          container: makeContainer({
            loadAcl: async () => ({ isSuperAdmin: true, features: ['*'], organizations: null }),
            resolveFeatureOrganizationAccess: async () => ({
              unrestricted: true,
              filterOrganizationIds: (cands: Array<{ id: string }>) => cands.map((c) => c.id),
            }),
          }),
        },
      ),
    ).toMatchObject({ ok: true })
  })

  it('refuses live, restored, re-deleted, wrong-tenant, expired, wrong-phrase, and overlapping purge attempts', async () => {
    const h = makeInMemoryHarness()
    const actor = makeSuperActor()

    // Live tenant (TENANT_B) refused with 422
    await expect(h.service.previewTenantPurge({ actor, tenantId: TENANT_B })).rejects.toMatchObject({
      code: 'tenant_ineligible',
      status: 422,
    })

    // Preview soft-deleted TENANT_A
    const preview = await h.service.previewTenantPurge({ actor, tenantId: TENANT_A })
    expect(preview.canApply).toBe(true)
    expect(preview.confirmationPhrase).toBe(buildTenantPurgeConfirmationPhrase(TENANT_A))
    expect(preview.counts.tables.organizations).toBe(2)

    // Wrong confirmation phrase -> 422
    await expect(
      h.service.applyTenantPurge({
        actor,
        tenantId: TENANT_A,
        planHash: preview.planHash,
        confirmationText: 'WRONG PHRASE',
      }),
    ).rejects.toMatchObject({ code: 'confirmation_phrase_mismatch', status: 422 })

    // Wrong tenant with valid token -> 409 plan_mismatch
    await expect(
      h.service.applyTenantPurge({
        actor,
        tenantId: TENANT_B,
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
      }),
    ).rejects.toMatchObject({ code: 'plan_mismatch', status: 409 })

    // Restored tenant after preview -> 422 tenant_ineligible
    h.tenants.get(TENANT_A)!.deletedAt = null
    await expect(
      h.service.applyTenantPurge({
        actor,
        tenantId: TENANT_A,
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
      }),
    ).rejects.toMatchObject({ code: 'tenant_ineligible', status: 422 })

    // Re-deleted at a DIFFERENT timestamp -> 409 plan_mismatch (stale soft-delete marker)
    h.tenants.get(TENANT_A)!.deletedAt = new Date('2026-12-14T11:55:00.000Z')
    await expect(
      h.service.applyTenantPurge({
        actor,
        tenantId: TENANT_A,
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
      }),
    ).rejects.toMatchObject({ code: 'plan_mismatch', status: 409 })

    // Fresh preview after re-delete, then expire past 15 minutes -> 409 plan_expired
    const preview2 = await h.service.previewTenantPurge({ actor, tenantId: TENANT_A })
    h.advanceTimeMs(16 * 60 * 1000)
    await expect(
      h.service.applyTenantPurge({
        actor,
        tenantId: TENANT_A,
        planHash: preview2.planHash,
        confirmationText: preview2.confirmationPhrase,
      }),
    ).rejects.toMatchObject({ code: 'plan_expired', status: 409 })

    // Fresh preview + apply succeeds, then second overlapping apply returns 409 operation_in_progress
    const preview3 = await h.service.previewTenantPurge({ actor, tenantId: TENANT_A })
    const preview4 = await h.service.previewTenantPurge({ actor, tenantId: TENANT_A })
    const applied = await h.service.applyTenantPurge({
      actor,
      tenantId: TENANT_A,
      planHash: preview3.planHash,
      confirmationText: preview3.confirmationPhrase,
    })
    expect(applied.status).toBe('queued')

    await expect(
      h.service.applyTenantPurge({
        actor,
        tenantId: TENANT_A,
        planHash: preview4.planHash,
        confirmationText: preview4.confirmationPhrase,
      }),
    ).rejects.toMatchObject({ code: 'operation_in_progress', status: 409 })
  })

  it('fails closed when an unmapped snapshot table or unmapped live table is present', async () => {
    const h = makeInMemoryHarness({ extraUnmapped: true, unmappedLiveTable: true })
    const actor = makeSuperActor()

    const preview = await h.service.previewTenantPurge({ actor, tenantId: TENANT_A })
    expect(preview.canApply).toBe(false)
    expect(preview.unresolvedStores.map((u) => u.code)).toEqual(
      expect.arrayContaining(['unmapped_table', 'unmapped_live_table']),
    )

    await expect(
      h.service.applyTenantPurge({
        actor,
        tenantId: TENANT_A,
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
      }),
    ).rejects.toMatchObject({ code: 'plan_blocked', status: 422 })
  })

  it('handles partial attachment storage outage by leaving failing row and tenants intact, blocking directory restore, then completing cleanly after recovery', async () => {
    const att1: AttachmentRow = {
      id: '33333333-3333-4333-8333-333333333331',
      tenantId: TENANT_A,
      organizationId: ORG_ACTIVE,
      partitionCode: 'privateAttachments',
      storagePath: `org_${ORG_ACTIVE}/tenant_${TENANT_A}/file1.txt`,
      storageDriver: 'local',
    }
    const att2: AttachmentRow = {
      id: '33333333-3333-4333-8333-333333333332',
      tenantId: TENANT_A,
      organizationId: ORG_ARCHIVED,
      partitionCode: 'privateAttachments',
      storagePath: `org_${ORG_ARCHIVED}/tenant_${TENANT_A}/file2.txt`,
      storageDriver: 'local',
    }
    const controlAtt: AttachmentRow = {
      id: '44444444-4444-4444-8444-444444444444',
      tenantId: TENANT_B,
      organizationId: '55555555-5555-4555-8555-555555555555',
      partitionCode: 'privateAttachments',
      storagePath: `org_ctrl/tenant_${TENANT_B}/keep.txt`,
      storageDriver: 'local',
    }

    const externalPruneMock = jest.fn(async (_scope, _cutoff, opts) => ({
      deleted: opts.dryRun ? 3 : 3,
      anonymized: 0,
      done: true,
    }))

    const h = makeInMemoryHarness({
      attachments: [att1, att2, controlAtt],
      customers: [
        { id: crypto.randomUUID(), tenantId: TENANT_A },
        { id: crypto.randomUUID(), tenantId: TENANT_B },
      ],
      outsideRows: [
        { id: crypto.randomUUID(), tenantId: TENANT_A },
        { id: crypto.randomUUID(), tenantId: TENANT_B },
      ],
      failingPaths: new Set([att2.storagePath]),
      externalHandler: { pruneExpired: externalPruneMock },
      externalModules: [
        {
          id: 'agent_orchestrator',
          privacy: {
            dataClasses: [
              {
                id: 'agent_orchestrator.runs',
                subjectKinds: ['customers:person'],
                tables: ['process_instances'],
                handler: 'agentOrchestratorPrivacyHandler',
                eraseMode: 'delete',
                capabilities: ['export', 'erase', 'retention'],
                derivedStores: ['agent-run-artifacts'],
              },
            ],
          },
        },
      ],
    })
    const actor = makeSuperActor()
    const interlock = createPrivacyTenantPurgeInterlock()

    // First attempt: att1 deletes, att2 fails storage -> incomplete, tenants preserved
    const preview1 = await h.service.previewTenantPurge({ actor, tenantId: TENANT_A })
    expect(preview1.canApply).toBe(true)
    const applied1 = await h.service.applyTenantPurge({
      actor,
      tenantId: TENANT_A,
      planHash: preview1.planHash,
      confirmationText: preview1.confirmationPhrase,
    })

    // While queued, directory restore interlock rejects restore with 409!
    await expect(interlock.assertCanMutateTenant(h.em, TENANT_A, 'restore')).rejects.toMatchObject({
      status: 409,
      body: { code: 'tenant_purge_in_progress' },
    })

    const outcome1 = await h.service.executePurgeOperation(applied1.operationId)
    expect(outcome1.status).toBe('incomplete')
    expect(outcome1.unresolvedStores).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'attachment_storage_delete_failed' })]),
    )
    expect(h.deletedStoragePaths).toEqual([att1.storagePath])
    // Failing attachment row and tenant row remain for retry
    expect(h.getAttachments().map((a) => a.id)).toEqual([att2.id, controlAtt.id])
    expect(h.tenants.has(TENANT_A)).toBe(true)

    // While incomplete (partially purged), directory restore interlock STILL blocks restore!
    await expect(interlock.assertCanMutateTenant(h.em, TENANT_A, 'restore')).rejects.toMatchObject({
      status: 409,
      body: { code: 'tenant_purge_in_progress' },
    })

    // Storage recovers -> fresh preview & apply completes cleanly!
    h.failingPaths.clear()
    const preview2 = await h.service.previewTenantPurge({ actor, tenantId: TENANT_A })
    expect(preview2.counts.files.attachments).toBe(1)
    const applied2 = await h.service.applyTenantPurge({
      actor,
      tenantId: TENANT_A,
      planHash: preview2.planHash,
      confirmationText: preview2.confirmationPhrase,
    })
    const outcome2 = await h.service.executePurgeOperation(applied2.operationId)
    expect(outcome2.status).toBe('completed')
    expect(outcome2.unresolvedStores).toEqual([])

    // All TENANT_A data gone; TENANT_B control data 100% intact
    expect(h.deletedStoragePaths).toEqual([att1.storagePath, att2.storagePath])
    expect(h.tenants.has(TENANT_A)).toBe(false)
    expect(h.tenants.has(TENANT_B)).toBe(true)
    expect(h.getOrgs().filter((o) => o.tenantId === TENANT_A)).toHaveLength(0)
    expect(h.getCustomers().map((c) => c.tenantId)).toEqual([TENANT_B])
    expect(h.getAttachments().map((a) => a.id)).toEqual([controlAtt.id])
    expect(h.getOutsideRows().map((r) => r.tenantId)).toEqual([TENANT_B])
    expect(h.searchService.purge).toHaveBeenCalledWith('customers:customer_entity', TENANT_A)
    expect(h.clearIndexMock).toHaveBeenCalledWith(TENANT_A)
    expect(externalPruneMock).toHaveBeenCalled()

    // Retained instance-level audit log entry written with tenantId: null
    expect(h.actionLogs).toHaveLength(1)
    expect(h.actionLogs[0]).toMatchObject({
      tenantId: null,
      organizationId: null,
      commandId: 'privacy.tenant.purge',
      resourceId: applied2.operationId,
    })
    // Operation ledger rows retained for audit/status inspection
    expect(h.ops.has(applied2.operationId)).toBe(true)
  })

  it('finalizes as incomplete and releases lease on unexpected execution error instead of stranding in running', async () => {
    const h = makeInMemoryHarness()
    const actor = makeSuperActor()
    const preview = await h.service.previewTenantPurge({ actor, tenantId: TENANT_A })
    const applied = await h.service.applyTenantPurge({
      actor,
      tenantId: TENANT_A,
      planHash: preview.planHash,
      confirmationText: preview.confirmationPhrase,
    })

    const crashingService = createPrivacyTenantPurgeService({
      container: h.container,
      em: h.em,
      inspectLiveInventory: async () => {
        throw new Error('simulated live schema outage')
      },
    })

    const outcome = await crashingService.executePurgeOperation(applied.operationId)
    expect(outcome.status).toBe('incomplete')
    expect(outcome.unresolvedStores).toEqual([
      expect.objectContaining({ code: 'unexpected_error' }),
    ])
    const stored = h.ops.get(applied.operationId)
    expect(stored?.status).toBe('incomplete')
    expect(stored?.leaseId).toBeNull()
    expect(stored?.leaseExpiresAt).toBeNull()
    expect(stored?.lastErrorCode).toBe('unexpected_error')
  })
})
