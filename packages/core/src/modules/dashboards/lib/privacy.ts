import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  PrivacyCountResult,
  PrivacyEraseOptions,
  PrivacyEraseResult,
  PrivacyEraseTableBreakdown,
  PrivacyExportResult,
  PrivacyHandler,
  PrivacyRecordRef,
  PrivacyRequest,
  PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { DashboardLayout, DashboardUserWidgets } from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function emptyEraseResult(): PrivacyEraseResult {
  return {
    deleted: 0,
    anonymized: 0,
    retained: [],
    touched: [],
    deletedRefs: [],
    anonymizedRefs: [],
    filesToDelete: [],
    blockers: [],
    tableBreakdown: [],
  }
}

function buildLayoutWhere(scope: PrivacyScope, userId: string): FilterQuery<DashboardLayout> {
  if (!scope.organizationId) {
    return { userId, tenantId: scope.tenantId }
  }
  return {
    userId,
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

function buildUserWidgetsWhere(scope: PrivacyScope, userId: string): FilterQuery<DashboardUserWidgets> {
  if (!scope.organizationId) {
    return { userId, tenantId: scope.tenantId }
  }
  return {
    userId,
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

async function loadUserDashboards(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
): Promise<{ layouts: DashboardLayout[]; userWidgets: DashboardUserWidgets[] }> {
  const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null }
  const [layouts, userWidgets] = await Promise.all([
    findWithDecryption(
      em,
      DashboardLayout,
      buildLayoutWhere(scope, userId),
      { orderBy: { createdAt: 'asc', id: 'asc' } },
      decryptScope,
    ),
    findWithDecryption(
      em,
      DashboardUserWidgets,
      buildUserWidgetsWhere(scope, userId),
      { orderBy: { createdAt: 'asc', id: 'asc' } },
      decryptScope,
    ),
  ])
  return { layouts, userWidgets }
}

export async function deleteDashboardsForUser(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
  opts?: { dryRun?: boolean },
): Promise<PrivacyEraseResult> {
  if (!scope.tenantId || !userId || !UUID_RE.test(userId)) {
    return emptyEraseResult()
  }

  const { layouts, userWidgets } = await loadUserDashboards(em, scope, userId)
  if (layouts.length === 0 && userWidgets.length === 0) {
    return emptyEraseResult()
  }

  const deletedRefs: PrivacyRecordRef[] = [
    ...layouts.map((row) => ({
      entityType: 'dashboards:dashboard_layout',
      recordId: row.id,
      organizationId: row.organizationId ?? null,
    })),
    ...userWidgets.map((row) => ({
      entityType: 'dashboards:dashboard_user_widgets',
      recordId: row.id,
      organizationId: row.organizationId ?? null,
    })),
  ]

  const tableBreakdown: PrivacyEraseTableBreakdown[] = []
  if (layouts.length > 0) {
    tableBreakdown.push({ table: 'dashboard_layouts', action: 'delete', count: layouts.length })
  }
  if (userWidgets.length > 0) {
    tableBreakdown.push({ table: 'dashboard_user_widgets', action: 'delete', count: userWidgets.length })
  }

  if (!opts?.dryRun) {
    if (layouts.length > 0) {
      await em.nativeDelete(DashboardLayout, {
        id: { $in: layouts.map((row) => row.id) },
        tenantId: scope.tenantId,
      })
    }
    if (userWidgets.length > 0) {
      await em.nativeDelete(DashboardUserWidgets, {
        id: { $in: userWidgets.map((row) => row.id) },
        tenantId: scope.tenantId,
      })
    }
  }

  return {
    deleted: layouts.length + userWidgets.length,
    anonymized: 0,
    retained: [],
    touched: deletedRefs,
    deletedRefs,
    anonymizedRefs: [],
    filesToDelete: [],
    blockers: [],
    tableBreakdown,
  }
}

export function createDashboardsPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return { sections: [], files: 0 }
      }
      const { layouts, userWidgets } = await loadUserDashboards(em, request.scope, request.subject.id)
      const sections: PrivacyCountResult['sections'] = []
      if (layouts.length > 0) {
        sections.push({ key: 'dashboard_layouts', records: layouts.length })
      }
      if (userWidgets.length > 0) {
        sections.push({ key: 'dashboard_user_widgets', records: userWidgets.length })
      }
      return { sections, files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return { sections: [] }
      }
      const { layouts, userWidgets } = await loadUserDashboards(em, request.scope, request.subject.id)
      const sections: PrivacyExportResult['sections'] = []
      if (layouts.length > 0) {
        sections.push({
          key: 'dashboard_layouts',
          records: layouts.map((row) => ({
            id: row.id,
            organizationId: row.organizationId ?? null,
            layoutJson: row.layoutJson,
            createdAt: toIso(row.createdAt),
            updatedAt: toIso(row.updatedAt),
            deletedAt: toIso(row.deletedAt),
          })),
        })
      }
      if (userWidgets.length > 0) {
        sections.push({
          key: 'dashboard_user_widgets',
          records: userWidgets.map((row) => ({
            id: row.id,
            organizationId: row.organizationId ?? null,
            mode: row.mode,
            widgetIdsJson: row.widgetIdsJson,
            createdAt: toIso(row.createdAt),
            updatedAt: toIso(row.updatedAt),
            deletedAt: toIso(row.deletedAt),
          })),
        })
      }
      return { sections }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'auth:user' || !UUID_RE.test(request.subject.id)) {
        return emptyEraseResult()
      }
      const userId = request.subject.id
      const run = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> =>
        deleteDashboardsForUser(ownerTx ?? em, request.scope, userId, { dryRun: opts.dryRun })
      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', run) : run()
    },
  }
}
