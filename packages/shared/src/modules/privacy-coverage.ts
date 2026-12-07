import fs from 'node:fs'
import path from 'node:path'
import {
  collectPrivacyDeclarations,
  validatePrivacyDeclaration,
  type PrivacyModuleDeclaration,
} from './privacy'

export type PrivacyCoverageViolationCode =
  | 'unclaimed_table'
  | 'invalid_declaration'
  | 'unknown_claimed_table'
  | 'unknown_exempt_table'
  | 'stale_baseline_entry'
  | 'baseline_limit_exceeded'
  | 'missing_identifier_kinds'
  | 'duplicate_class_id'
  | 'duplicate_table_claim'

export type PrivacyCoverageViolation = {
  code: PrivacyCoverageViolationCode
  moduleId?: string
  table?: string
  classId?: string
  message: string
}

export type PrivacyCoverageOptions = {
  moduleRoots: string[]
  baselinePath?: string
  maxBaseline?: number
  loadDeclaration?: (filePath: string) => Promise<unknown> | unknown
}

export type PrivacyCoverageReport = {
  ok: boolean
  modulesChecked: number
  tablesChecked: number
  claimedTables: number
  exemptTables: number
  baselinedTables: number
  violations: PrivacyCoverageViolation[]
}

type SnapshotFile = {
  tables?: Array<{ name?: string }>
}

function defaultLoadDeclaration(filePath: string): unknown {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require(filePath)
  return mod?.default ?? mod?.privacy ?? mod
}

function readSnapshotTables(moduleDir: string): string[] {
  const snapshotPath = path.join(moduleDir, 'migrations', '.snapshot-open-mercato.json')
  if (!fs.existsSync(snapshotPath)) return []
  const raw = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as SnapshotFile
  const names = (raw.tables ?? [])
    .map((entry) => (typeof entry?.name === 'string' ? entry.name.trim() : ''))
    .filter((name) => name.length > 0)
  return Array.from(new Set(names)).sort((a, b) => a.localeCompare(b))
}

function findPrivacyFile(moduleDir: string): string | null {
  for (const filename of ['privacy.ts', 'privacy.mts', 'privacy.js', 'privacy.mjs']) {
    const candidate = path.join(moduleDir, filename)
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function readBaseline(baselinePath?: string): string[] {
  if (!baselinePath || !fs.existsSync(baselinePath)) return []
  const raw = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as unknown
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string')
  }
  if (raw && typeof raw === 'object' && Array.isArray((raw as { tables?: unknown }).tables)) {
    return (raw as { tables: unknown[] }).tables.filter((item): item is string => typeof item === 'string')
  }
  throw new Error(`[privacy-coverage] Invalid baseline format in ${baselinePath}`)
}

export async function checkPrivacyCoverage(options: PrivacyCoverageOptions): Promise<PrivacyCoverageReport> {
  const loadDeclaration = options.loadDeclaration ?? defaultLoadDeclaration
  const violations: PrivacyCoverageViolation[] = []
  const baselineList = readBaseline(options.baselinePath)
  const baselineSet = new Set(baselineList)

  if (options.maxBaseline !== undefined && baselineList.length > options.maxBaseline) {
    violations.push({
      code: 'baseline_limit_exceeded',
      message: `Baseline has ${baselineList.length} entries, exceeding maxBaseline (${options.maxBaseline})`,
    })
  }

  const discoveredModules: Array<{ moduleId: string; dir: string; tables: string[]; privacyFile: string | null }> = []
  for (const root of options.moduleRoots) {
    if (!fs.existsSync(root)) continue
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(root, entry.name)
      const tables = readSnapshotTables(dir)
      const privacyFile = findPrivacyFile(dir)
      if (tables.length === 0 && !privacyFile) continue
      discoveredModules.push({ moduleId: entry.name, dir, tables, privacyFile })
    }
  }

  const validDeclarations: Array<{ moduleId: string; declaration: PrivacyModuleDeclaration }> = []
  const declarationsByModule = new Map<string, PrivacyModuleDeclaration>()

  for (const mod of discoveredModules) {
    if (!mod.privacyFile) continue
    try {
      const loaded = await loadDeclaration(mod.privacyFile)
      const validated = validatePrivacyDeclaration(mod.moduleId, loaded)
      declarationsByModule.set(mod.moduleId, validated)
      validDeclarations.push({ moduleId: mod.moduleId, declaration: validated })
    } catch (error) {
      violations.push({
        code: 'invalid_declaration',
        moduleId: mod.moduleId,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  try {
    collectPrivacyDeclarations(validDeclarations)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code: PrivacyCoverageViolationCode = message.includes('Duplicate data class id')
      ? 'duplicate_class_id'
      : message.includes('claimed twice')
        ? 'duplicate_table_claim'
        : 'invalid_declaration'
    violations.push({ code, message })
  }

  const allKnownKeys = new Set<string>()
  let claimedTablesCount = 0
  let exemptTablesCount = 0
  let baselinedTablesCount = 0

  for (const mod of discoveredModules) {
    const snapshotSet = new Set(mod.tables)
    const decl = declarationsByModule.get(mod.moduleId)
    const claimedInModule = new Set<string>()
    const exemptInModule = new Set<string>()

    if (decl) {
      for (const dataClass of decl.dataClasses) {
        if (dataClass.subjectKinds.length > 0 && (!dataClass.identifierKinds || dataClass.identifierKinds.length === 0)) {
          violations.push({
            code: 'missing_identifier_kinds',
            moduleId: mod.moduleId,
            classId: dataClass.id,
            message: `Data class "${dataClass.id}" declares subjectKinds [${dataClass.subjectKinds.join(', ')}] but no identifierKinds`,
          })
        }
        for (const table of dataClass.tables) {
          claimedInModule.add(table)
          if (!snapshotSet.has(table)) {
            violations.push({
              code: 'unknown_claimed_table',
              moduleId: mod.moduleId,
              classId: dataClass.id,
              table,
              message: `Data class "${dataClass.id}" claims table "${table}" which is absent from ${mod.moduleId}'s snapshot`,
            })
          }
        }
      }
      for (const table of Object.keys(decl.exemptTables ?? {})) {
        exemptInModule.add(table)
        if (!snapshotSet.has(table)) {
          violations.push({
            code: 'unknown_exempt_table',
            moduleId: mod.moduleId,
            table,
            message: `Module "${mod.moduleId}" exempts table "${table}" which is absent from its snapshot`,
          })
        }
      }
    }

    for (const table of mod.tables) {
      const key = `${mod.moduleId}:${table}`
      allKnownKeys.add(key)
      const isClaimed = claimedInModule.has(table)
      const isExempt = exemptInModule.has(table)
      const isBaselined = baselineSet.has(key)

      if (isClaimed) claimedTablesCount += 1
      if (isExempt) exemptTablesCount += 1

      if (isClaimed || isExempt) {
        if (isBaselined) {
          violations.push({
            code: 'stale_baseline_entry',
            moduleId: mod.moduleId,
            table,
            message: `Baseline entry "${key}" is now ${isClaimed ? 'claimed' : 'exempt'} and must be removed from the baseline`,
          })
        }
      } else if (isBaselined) {
        baselinedTablesCount += 1
      } else {
        violations.push({
          code: 'unclaimed_table',
          moduleId: mod.moduleId,
          table,
          message: `Table "${key}" is neither claimed in privacy.ts nor exempt with a reason`,
        })
      }
    }
  }

  for (const key of baselineSet) {
    if (!allKnownKeys.has(key)) {
      violations.push({
        code: 'stale_baseline_entry',
        message: `Baseline entry "${key}" no longer exists in any module snapshot`,
      })
    }
  }

  return {
    ok: violations.length === 0,
    modulesChecked: discoveredModules.length,
    tablesChecked: allKnownKeys.size,
    claimedTables: claimedTablesCount,
    exemptTables: exemptTablesCount,
    baselinedTables: baselinedTablesCount,
    violations,
  }
}
