import type {
  DataExitGdprReturnExternalObjectSource,
  DataExitProfile,
  DataExitScope,
  DataExitStrategy,
  ModuleDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { REQUIRED_EXTERNAL_OBJECT_KINDS, sanitizeGdprReturnPolicy } from './gdprReturn'
import type { ManifestUnresolvedSource } from './manifest'
import { EXPLICIT_PARENT_RULES, GLOBAL_TABLES, SELF_EXCLUDED_MODULES } from './parentRules'
import { isRuleUsableInScope, resolveScopeRules, type TableDescriptor } from './scope'
import {
  getDerivedUnmappedTableReason,
  getLegacyUnmappedTableReason,
  isTableDenied,
  partitionColumns,
} from './secretsDenylist'
import type { TableExportPlan } from './tableJsonExporter'

export const UNMAPPED_MODULE_ID = '_unmapped'
export const ATTACHMENT_ENTITY_ID = 'attachments:attachment'

export type PlannedTableItem = {
  kind: 'table'
  moduleId: string
  strategyId: string
  format: 'json'
  entityId: string | null
  file: string
  plan: TableExportPlan
  unmapped: boolean
}

export type PlannedStrategyItem = {
  kind: 'strategy'
  moduleId: string
  strategyId: string
  format: string
  strategy: DataExitStrategy
}

export type PlannedItem = PlannedTableItem | PlannedStrategyItem

export type PlannedExternalObjectSource = {
  moduleId: string
  source: DataExitGdprReturnExternalObjectSource
}

export type PlanSkip = {
  moduleId: string
  table: string
  entityId: string | null
  reason:
    | 'no_tenant_rule'
    | 'tenant_only_in_organization_scope'
    | 'credential_table'
    | 'global_table'
    | 'declared_exclusion'
    | 'derived_unmapped_table'
    | 'legacy_unmapped_table'
    | 'missing_projection'
    | 'unmapped_table_missing_projection'
  detail?: string
}

export type DataExitPlan = {
  profile: DataExitProfile
  items: PlannedItem[]
  skipped: PlanSkip[]
  policyExemptions: PlanSkip[]
  unresolvedSources: ManifestUnresolvedSource[]
  externalObjectSources: PlannedExternalObjectSource[]
  omittedColumns: Record<string, string[]>
  omittedNestedPaths?: Record<string, string[]>
  readable?: Record<string, TableExportPlan>
}

export type PlanInput = {
  tables: readonly TableDescriptor[]
  declarations: readonly ModuleDataExitDeclaration[]
  scope: DataExitScope
  profile?: DataExitProfile
  includeFiles?: boolean
  moduleIds?: readonly string[] | null
  hashFieldsByEntity?: Readonly<Record<string, readonly string[]>>
  mode?: 'encrypted' | 'plain'
}

export function tableFileName(table: TableDescriptor): string {
  const base = table.entityId ? table.entityId.slice(table.entityId.indexOf(':') + 1) : table.tableName
  return `${base}.jsonl`
}

export function tableStrategyId(table: TableDescriptor): string {
  return `table-json:${table.entityId ?? `${UNMAPPED_MODULE_ID}:${table.tableName}`}`
}

export function buildDataExitPlan(input: PlanInput): DataExitPlan {
  const { tables, declarations, scope } = input
  const profile: DataExitProfile = input.profile ?? 'standard'
  const usePlainAllowlist = profile === 'gdpr_return' || input.mode === 'plain'
  const includeFiles = input.includeFiles !== false
  const moduleFilter = input.moduleIds && input.moduleIds.length > 0 ? new Set(input.moduleIds) : null
  const declarationByModule = new Map(declarations.map((declaration) => [declaration.moduleId, declaration]))
  const claimed = new Map<string, string>()
  const readable: Record<string, TableExportPlan> = {}
  const items: PlannedItem[] = []
  const skipped: PlanSkip[] = []
  const policyExemptions: PlanSkip[] = []
  const unresolvedSources: ManifestUnresolvedSource[] = []
  const externalObjectSources: PlannedExternalObjectSource[] = []
  const omittedColumns: Record<string, string[]> = {}
  const omittedNestedPaths: Record<string, string[]> = {}

  const includeModule = (moduleId: string) =>
    !SELF_EXCLUDED_MODULES.has(moduleId) && (moduleFilter === null || moduleFilter.has(moduleId))

  if (profile === 'standard') {
    for (const declaration of declarations) {
      if (!includeModule(declaration.moduleId)) continue
      for (const strategy of declaration.strategies ?? []) {
        for (const entityId of strategy.entities) claimed.set(entityId, strategy.id)
        items.push({
          kind: 'strategy',
          moduleId: declaration.moduleId,
          strategyId: strategy.id,
          format: strategy.format ?? 'json',
          strategy,
        })
      }
    }
  } else {
    for (const declaration of declarations) {
      if (!includeModule(declaration.moduleId)) continue
      if (includeFiles) {
        for (const source of declaration.gdprReturn?.externalObjects ?? []) {
          externalObjectSources.push({ moduleId: declaration.moduleId, source })
        }
      }
      for (const strategy of declaration.strategies ?? []) {
        if (strategy.entities.length === 0) {
          unresolvedSources.push({
            kind: 'strategy_projection',
            moduleId: declaration.moduleId,
            target: strategy.id,
            reason: 'strategy_without_gdpr_projection',
          })
        }
      }
    }
    externalObjectSources.sort(
      (left, right) => left.moduleId.localeCompare(right.moduleId) || left.source.id.localeCompare(right.source.id),
    )
  }

  const externalSourceKindsByModule = new Map<string, Set<string>>()
  for (const entry of externalObjectSources) {
    const kinds = externalSourceKindsByModule.get(entry.moduleId) ?? new Set<string>()
    kinds.add(entry.source.kind)
    externalSourceKindsByModule.set(entry.moduleId, kinds)
  }
  const seenMissingExternalTargets = new Set<string>()
  const candidates = tables.filter((table) => includeModule(table.moduleId))
  const resolved = resolveScopeRules(candidates, EXPLICIT_PARENT_RULES)

  for (const entry of resolved) {
    const table = entry.table
    const declaration = declarationByModule.get(table.moduleId)
    const base = { moduleId: table.moduleId, table: table.tableName, entityId: table.entityId }
    const recordPolicyExemption = (skip: PlanSkip) => {
      skipped.push(skip)
      policyExemptions.push(skip)
    }
    if (isTableDenied(table.tableName)) {
      recordPolicyExemption({ ...base, reason: 'credential_table' })
      continue
    }
    if (Object.prototype.hasOwnProperty.call(GLOBAL_TABLES, table.tableName)) {
      recordPolicyExemption({ ...base, reason: 'global_table' })
      continue
    }
    const exclusion = table.entityId ? declaration?.exclude?.[table.entityId] : undefined
    if (exclusion) {
      recordPolicyExemption({ ...base, reason: 'declared_exclusion', detail: exclusion.reason })
      continue
    }
    if (profile === 'gdpr_return' && !table.entityId && table.moduleId === UNMAPPED_MODULE_ID) {
      const derivedReason = getDerivedUnmappedTableReason(table.tableName, table.columns)
      if (derivedReason) {
        recordPolicyExemption({ ...base, reason: 'derived_unmapped_table', detail: derivedReason })
        continue
      }
      const legacyReason = getLegacyUnmappedTableReason(table.tableName)
      if (legacyReason) {
        recordPolicyExemption({ ...base, reason: 'legacy_unmapped_table', detail: legacyReason })
        continue
      }
    }
    if (!entry.rule) {
      recordPolicyExemption({ ...base, reason: 'no_tenant_rule' })
      continue
    }
    if (!isRuleUsableInScope(entry.rule, scope)) {
      recordPolicyExemption({ ...base, reason: 'tenant_only_in_organization_scope' })
      continue
    }

    const extraDenied = new Set<string>([
      ...((table.entityId && declaration?.denyFields?.[table.entityId]) || []),
      ...((table.entityId && input.hashFieldsByEntity?.[table.entityId]) || []),
    ])

    if (usePlainAllowlist) {
      if (!table.entityId) {
        skipped.push({ ...base, reason: 'unmapped_table_missing_projection' })
        if (profile === 'gdpr_return') {
          unresolvedSources.push({
            kind: 'entity_projection',
            moduleId: table.moduleId,
            target: table.tableName,
            reason: 'unmapped_table_missing_projection',
          })
        }
        continue
      }

      const requiredExternalKind = REQUIRED_EXTERNAL_OBJECT_KINDS[table.entityId]
      if (
        profile === 'gdpr_return' &&
        includeFiles &&
        requiredExternalKind &&
        !externalSourceKindsByModule.get(table.moduleId)?.has(requiredExternalKind) &&
        !seenMissingExternalTargets.has(table.entityId)
      ) {
        seenMissingExternalTargets.add(table.entityId)
        unresolvedSources.push({
          kind: 'external_object_source',
          moduleId: table.moduleId,
          target: table.entityId,
          reason: 'missing_external_object_source',
        })
      }

      const declaredPolicy = declaration?.gdprReturn?.entities?.[table.entityId]
      if (!declaredPolicy) {
        skipped.push({ ...base, reason: 'missing_projection' })
        if (profile === 'gdpr_return') {
          unresolvedSources.push({
            kind: 'entity_projection',
            moduleId: table.moduleId,
            target: table.entityId,
            reason: 'missing_projection',
          })
        }
        continue
      }

      const sanitized = sanitizeGdprReturnPolicy(table.columns, declaredPolicy, extraDenied)
      if (sanitized.omittedColumns.length > 0) omittedColumns[table.entityId] = sanitized.omittedColumns
      if (sanitized.omittedNestedPaths.length > 0) omittedNestedPaths[table.entityId] = sanitized.omittedNestedPaths

      const tablePlan: TableExportPlan = {
        table,
        rule: entry.rule,
        exportedColumns: sanitized.exportedColumns,
        internalReadColumns: sanitized.internalReadColumns,
        omittedColumns: sanitized.omittedColumns,
        includeTenantSharedRows: declaration?.includeTenantSharedRowsInOrgScope === true,
        gdprReturnPolicy: sanitized.policy,
      }
      if (profile === 'standard' && claimed.has(table.entityId)) {
        readable[table.entityId] = tablePlan
        continue
      }
      readable[table.entityId] = tablePlan
      items.push({
        kind: 'table',
        moduleId: table.moduleId,
        strategyId: tableStrategyId(table),
        format: 'json',
        entityId: table.entityId,
        file: tableFileName(table),
        unmapped: false,
        plan: tablePlan,
      })
      continue
    }

    const { exported, omitted } = partitionColumns(table.columns, extraDenied)
    if (omitted.length > 0) omittedColumns[table.entityId ?? table.tableName] = omitted
    const tablePlan: TableExportPlan = {
      table,
      rule: entry.rule,
      exportedColumns: exported,
      omittedColumns: omitted,
      includeTenantSharedRows: declaration?.includeTenantSharedRowsInOrgScope === true,
    }
    if (table.entityId && claimed.has(table.entityId)) {
      readable[table.entityId] = tablePlan
      continue
    }
    if (table.entityId) readable[table.entityId] = tablePlan
    items.push({
      kind: 'table',
      moduleId: table.moduleId,
      strategyId: tableStrategyId(table),
      format: 'json',
      entityId: table.entityId,
      file: tableFileName(table),
      unmapped: table.entityId === null,
      plan: tablePlan,
    })
  }

  items.sort((left, right) => left.moduleId.localeCompare(right.moduleId) || left.strategyId.localeCompare(right.strategyId))
  unresolvedSources.sort(
    (left, right) =>
      left.moduleId.localeCompare(right.moduleId) ||
      left.kind.localeCompare(right.kind) ||
      left.target.localeCompare(right.target) ||
      left.reason.localeCompare(right.reason),
  )

  return {
    profile,
    items,
    skipped,
    policyExemptions,
    unresolvedSources,
    externalObjectSources,
    omittedColumns,
    ...(profile === 'gdpr_return' ? { omittedNestedPaths } : {}),
    readable,
  }
}
