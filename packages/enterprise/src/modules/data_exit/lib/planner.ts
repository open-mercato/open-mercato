import type {
  DataExitScope,
  DataExitStrategy,
  ModuleDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { EXPLICIT_PARENT_RULES, GLOBAL_TABLES, SELF_EXCLUDED_MODULES } from './parentRules'
import { isRuleUsableInScope, resolveScopeRules, type TableDescriptor } from './scope'
import { DENIED_TABLES, partitionColumns } from './secretsDenylist'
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

export type PlanSkip = {
  moduleId: string
  table: string
  entityId: string | null
  reason: 'no_tenant_rule' | 'tenant_only_in_organization_scope' | 'credential_table' | 'global_table' | 'declared_exclusion'
  detail?: string
}

export type DataExitPlan = {
  items: PlannedItem[]
  skipped: PlanSkip[]
  omittedColumns: Record<string, string[]>
  readable?: Record<string, TableExportPlan>
}

export type PlanInput = {
  tables: readonly TableDescriptor[]
  declarations: readonly ModuleDataExitDeclaration[]
  scope: DataExitScope
  moduleIds?: readonly string[] | null
  hashFieldsByEntity?: Readonly<Record<string, readonly string[]>>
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
  const moduleFilter = input.moduleIds && input.moduleIds.length > 0 ? new Set(input.moduleIds) : null
  const declarationByModule = new Map(declarations.map((declaration) => [declaration.moduleId, declaration]))
  const claimed = new Map<string, string>()
  const readable: Record<string, TableExportPlan> = {}
  const items: PlannedItem[] = []
  const skipped: PlanSkip[] = []
  const omittedColumns: Record<string, string[]> = {}

  const includeModule = (moduleId: string) =>
    !SELF_EXCLUDED_MODULES.has(moduleId) && (moduleFilter === null || moduleFilter.has(moduleId))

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

  const candidates = tables.filter((table) => includeModule(table.moduleId))
  const resolved = resolveScopeRules(candidates, EXPLICIT_PARENT_RULES)
  for (const entry of resolved) {
    const table = entry.table
    const declaration = declarationByModule.get(table.moduleId)
    const base = { moduleId: table.moduleId, table: table.tableName, entityId: table.entityId }
    if (table.tableName in DENIED_TABLES) {
      skipped.push({ ...base, reason: 'credential_table' })
      continue
    }
    if (table.tableName in GLOBAL_TABLES) {
      skipped.push({ ...base, reason: 'global_table' })
      continue
    }
    const exclusion = table.entityId ? declaration?.exclude?.[table.entityId] : undefined
    if (exclusion) {
      skipped.push({ ...base, reason: 'declared_exclusion', detail: exclusion.reason })
      continue
    }
    if (!entry.rule) {
      skipped.push({ ...base, reason: 'no_tenant_rule' })
      continue
    }
    if (!isRuleUsableInScope(entry.rule, scope)) {
      skipped.push({ ...base, reason: 'tenant_only_in_organization_scope' })
      continue
    }
    const extraDenied = new Set<string>([
      ...((table.entityId && declaration?.denyFields?.[table.entityId]) || []),
      ...((table.entityId && input.hashFieldsByEntity?.[table.entityId]) || []),
    ])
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
  return { items, skipped, omittedColumns, readable }
}
