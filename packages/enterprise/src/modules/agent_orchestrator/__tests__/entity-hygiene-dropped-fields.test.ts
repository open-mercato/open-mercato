import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const moduleRoot = join(__dirname, '..')

const DROPPED_FIELD_PATTERNS: RegExp[] = [
  /\bui_metadata\b/,
  /\buiMetadata\b/,
  /\bassignee_user_id\b/,
  /\bassigneeUserId\b/,
  /\bteam_id\b/,
  /\bteamId\b/,
  /\bcontext_routing\b/,
  /\bcontextRouting\b/,
  /\bhuman_confirmed_at\b/,
  /\bhumanConfirmedAt\b/,
  /\bdisposition_by\b/,
  /\bdispositionBy\b/,
  /\bDEBOUNCE_SCAN_LIMIT\b/,
]

const AGENT_DEFINITION_ONLY_OUTCOME_SCHEMA_FILES = new Set(['data/entities.ts', 'data-exit.ts'])

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const fullPath = join(dir, entry)
    if (statSync(fullPath).isDirectory()) {
      if (entry === 'migrations' || entry === '__tests__' || entry === 'node_modules') return []
      return listSourceFiles(fullPath)
    }
    return /\.(ts|tsx)$/.test(entry) ? [fullPath] : []
  })
}

type SnapshotTable = { name: string; columns: Record<string, unknown> }

function snapshotColumns(table: string): string[] {
  const snapshot = JSON.parse(readFileSync(join(moduleRoot, 'migrations/.snapshot-open-mercato.json'), 'utf8')) as {
    tables: SnapshotTable[]
  }
  const found = snapshot.tables.find((candidate) => candidate.name === table)
  if (!found) throw new Error(`[internal] snapshot has no table ${table}`)
  return Object.keys(found.columns)
}

describe('agent_orchestrator entity hygiene', () => {
  it('leaves no source reference to a dropped field', () => {
    const files = listSourceFiles(moduleRoot)
    expect(files.length).toBeGreaterThan(100)
    const offenders = files.flatMap((file) => {
      const source = readFileSync(file, 'utf8')
      const rel = relative(moduleRoot, file)
      const hits = DROPPED_FIELD_PATTERNS.filter((pattern) => pattern.test(source)).map(
        (pattern) => `${rel}: ${pattern.source}`,
      )
      if (!AGENT_DEFINITION_ONLY_OUTCOME_SCHEMA_FILES.has(rel) && /\boutcome_schema\b/.test(source)) {
        hits.push(`${rel}: \\boutcome_schema\\b`)
      }
      return hits
    })
    expect(offenders).toEqual([])
  })

  it.each([
    ['process_definitions', ['workflow_mode'], ['outcome_schema', 'ui_metadata']],
    ['agent_definitions', ['outcome_schema', 'allowed_actions', 'definition_hash'], []],
    ['process_instances', ['docs_requested', 'question_open', 'triggered_by_kind', 'triggered_by_ref'], ['assignee_user_id', 'team_id']],
    ['agent_runs', [], ['context_routing', 'human_confirmed_at']],
    ['agent_eval_cases', ['external_key', 'source_id', 'input_key'], []],
    ['agent_proposals', ['disposition_by_user_id', 'disposition_rule', 'guard_results'], ['disposition_by']],
    ['agent_eval_case_runs', ['updated_at'], []],
    ['agent_run_artifacts', ['updated_at', 'source'], []],
    ['agent_delegation_grants', ['issuer', 'subject', 'audience'], []],
  ])('keeps the %s snapshot in step with the entity', (table, present, absent) => {
    const columns = snapshotColumns(table)
    for (const column of present) expect(columns).toContain(column)
    for (const column of absent) expect(columns).not.toContain(column)
  })
})
