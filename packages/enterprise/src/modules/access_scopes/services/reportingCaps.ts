import type { CacheStrategy } from '@open-mercato/cache'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import type { AccessScopeReportingCapsResponse } from '../data/validators'
import { buildAccessScopeTenantCacheTag } from '../lib/cacheTags'
import { invalidateHierarchyCrudCaches } from '../lib/crudCacheResources'
import { deleteAccessScopeCacheByTags } from './cacheContext'
import {
  ACCESS_SCOPES_CONFIG_MODULE,
  DEFAULT_REPORTING_CAPS,
  MAX_REPORTING_DEPTH_CAP,
  MAX_REPORTING_REACH_CAP,
  REPORTING_DEPTH_CAP_KEY,
  REPORTING_REACH_CAP_KEY,
} from '../lib/reportingCaps'
import { normalizeReportingCap } from '../lib/reportingHierarchy'
import { invalidateGrantCaches } from './grantAdministration'

export type ReportingCapsStore = Pick<ModuleConfigService, 'getRecord' | 'setValue'>

export type ReportingCapsState = {
  tenantId: string
  depthCap: number
  reachCap: number
  depthCapStored: number | null
  reachCapStored: number | null
  updatedAt: string | null
}

function latest(values: ReadonlyArray<string | null>): string | null {
  let result: string | null = null
  for (const value of values) {
    if (!value) continue
    if (result === null || Date.parse(value) > Date.parse(result)) result = value
  }
  return result
}

async function readTenantRecord(store: ReportingCapsStore, tenantId: string, name: string, max: number) {
  const record = await store.getRecord(ACCESS_SCOPES_CONFIG_MODULE, name, { tenantId })
  if (!record || record.tenantId !== tenantId) return { stored: null, updatedAt: null }
  const stored = normalizeReportingCap(record.value, 0, max)
  return { stored: stored > 0 ? stored : null, updatedAt: record.updatedAt ?? null }
}

export async function loadReportingCapsState(store: ReportingCapsStore, tenantId: string): Promise<ReportingCapsState> {
  const [depth, reach] = await Promise.all([
    readTenantRecord(store, tenantId, REPORTING_DEPTH_CAP_KEY, MAX_REPORTING_DEPTH_CAP),
    readTenantRecord(store, tenantId, REPORTING_REACH_CAP_KEY, MAX_REPORTING_REACH_CAP),
  ])
  return {
    tenantId,
    depthCap: depth.stored ?? DEFAULT_REPORTING_CAPS.depth,
    reachCap: reach.stored ?? DEFAULT_REPORTING_CAPS.reach,
    depthCapStored: depth.stored,
    reachCapStored: reach.stored,
    updatedAt: latest([depth.updatedAt, reach.updatedAt]),
  }
}

export async function writeReportingCaps(
  store: ReportingCapsStore,
  tenantId: string,
  caps: { depthCap: number | null; reachCap: number | null },
): Promise<void> {
  await store.setValue(ACCESS_SCOPES_CONFIG_MODULE, REPORTING_DEPTH_CAP_KEY, caps.depthCap, { tenantId })
  await store.setValue(ACCESS_SCOPES_CONFIG_MODULE, REPORTING_REACH_CAP_KEY, caps.reachCap, { tenantId })
}

export function serializeReportingCaps(state: ReportingCapsState): AccessScopeReportingCapsResponse {
  return {
    depthCap: state.depthCap,
    reachCap: state.reachCap,
    configured: state.depthCapStored !== null || state.reachCapStored !== null,
    updatedAt: state.updatedAt,
    defaults: { depthCap: DEFAULT_REPORTING_CAPS.depth, reachCap: DEFAULT_REPORTING_CAPS.reach },
    limits: { depthCap: MAX_REPORTING_DEPTH_CAP, reachCap: MAX_REPORTING_REACH_CAP },
  }
}

export async function invalidateReportingCapsCaches(container: SoftResolver, tenantId: string): Promise<void> {
  const cache = tryResolve<CacheStrategy>(container, 'cache')
  if (cache && typeof cache.deleteByTags === 'function') {
    await deleteAccessScopeCacheByTags(cache, [buildAccessScopeTenantCacheTag(tenantId)], [tenantId])
  }
  await invalidateGrantCaches(container, { tenantId, userId: null })
  await invalidateHierarchyCrudCaches(container, tenantId)
}
