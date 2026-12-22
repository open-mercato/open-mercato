import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import type { EntityManager } from '@mikro-orm/postgresql'
import { sql, type Kysely } from 'kysely'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { Report, ReportFolder } from './data/entities'
import { listVisibleDatasets, loadDataset } from './lib/datasets-registry'
import { buildAggregateShape, executeReport, readAggregateTimeoutMs } from './lib/execute'
import { bindFiltersToParameters } from './lib/parameters'
import { prepareAggregatePlan } from './lib/sql/aggregate'
import { buildAggregateStatement } from './lib/sql/build'
import {
  BENCH_REFERENCE_REPORTS,
  DEFAULT_BENCH_SEED,
  buildBenchResetStatements,
  buildLineSeedStatement,
  buildOrderSeedStatement,
  planSeedBatches,
  summarizeExplainAnalyze,
  summarizeTimings,
} from './lib/bench'

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const eqIdx = token.indexOf('=')
    if (eqIdx > 0) {
      flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1)
      continue
    }
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next
      i += 1
    } else {
      flags[key] = true
    }
  }
  return { positional, flags }
}

async function ensurePublicRoot(
  em: EntityManager,
  tenantId: string,
  organizationId: string,
): Promise<'created' | 'exists'> {
  const existing = await em.findOne(ReportFolder, {
    tenantId,
    organizationId,
    parentFolderId: null,
    kind: 'public',
    deletedAt: null,
  } as Record<string, unknown>)
  if (existing) return 'exists'
  const folder = em.create(ReportFolder, {
    organizationId,
    tenantId,
    parentFolderId: null,
    ownerUserId: null,
    kind: 'public',
    name: 'Public',
    position: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  em.persist(folder)
  await em.flush()
  return 'created'
}

const rebuildFoldersCommand: ModuleCli = {
  command: 'rebuild-folders',
  async run(argv) {
    const { flags } = parseArgs(argv)
    const targetTenant = typeof flags.tenant === 'string' ? flags.tenant : null
    const targetOrg = typeof flags.org === 'string' ? flags.org : null
    const container = await createRequestContainer()
    const em = (container.resolve('em') as EntityManager).fork()
    const orgFilter: Record<string, unknown> = {}
    if (targetOrg) orgFilter.id = targetOrg
    if (targetTenant) orgFilter.tenant = targetTenant
    const organizations = await em.find(Organization, orgFilter as Record<string, unknown>)
    let created = 0
    let existing = 0
    for (const org of organizations) {
      const tenantId = (org.tenant as unknown as { id?: string } | string | null)
      const tenantIdStr = typeof tenantId === 'string' ? tenantId : tenantId?.id ?? null
      if (!tenantIdStr) continue
      const result = await ensurePublicRoot(em, tenantIdStr, org.id)
      if (result === 'created') created += 1
      else existing += 1
    }
    console.log(`reports rebuild-folders: scanned ${organizations.length} organizations`)
    console.log(`  created: ${created}`)
    console.log(`  already-existed: ${existing}`)
  },
}

const listDatasetsCommand: ModuleCli = {
  command: 'list-datasets',
  async run() {
    const datasets = await listVisibleDatasets(new Set(['*']))
    if (datasets.length === 0) {
      console.log('No datasets declared. Add `<module>/reports.ts` declarations and run `yarn generate`.')
      return
    }
    console.log(`Declared datasets (${datasets.length}):`)
    for (const dataset of datasets) {
      const required = dataset.requiredFeatures && dataset.requiredFeatures.length
        ? ` requiredFeatures=[${dataset.requiredFeatures.join(', ')}]`
        : ''
      console.log(`  - ${dataset.id}\tmodule=${dataset.moduleId}${required}`)
      console.log(`      labelKey: ${dataset.labelKey}    entity: ${dataset.entityType}`)
      console.log(`      fields: ${dataset.fields.map((f) => f.key).join(', ')}`)
    }
  },
}

const runReportCommand: ModuleCli = {
  command: 'run',
  async run(argv) {
    const { positional, flags } = parseArgs(argv)
    const reportId = positional[0]
    if (!reportId) {
      console.error('Usage: mercato reports run <reportId> [--tenant <id>] [--org <id>] [--params <json>]')
      process.exitCode = 1
      return
    }
    const container = await createRequestContainer()
    const em = (container.resolve('em') as EntityManager).fork()
    const queryEngine = container.resolve('queryEngine') as QueryEngine

    const filter: Record<string, unknown> = { id: reportId, deletedAt: null }
    if (typeof flags.tenant === 'string') filter.tenantId = flags.tenant
    if (typeof flags.org === 'string') filter.organizationId = flags.org
    const report = await em.findOne(Report, filter)
    if (!report) {
      console.error(`Report '${reportId}' not found`)
      process.exitCode = 1
      return
    }

    const dataset = await loadDataset(report.datasetId, new Set(['*']))
    if (!dataset) {
      console.error(`Dataset '${report.datasetId}' not visible (CLI uses super-admin features)`)
      process.exitCode = 1
      return
    }

    let params: Record<string, unknown> = {}
    if (typeof flags.params === 'string') {
      try {
        const parsed = JSON.parse(flags.params)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          params = parsed as Record<string, unknown>
        } else {
          throw new Error('params must be a JSON object')
        }
      } catch (err) {
        console.error(`Invalid --params JSON: ${(err as Error).message}`)
        process.exitCode = 1
        return
      }
    }

    const definition = report.definitionJson as ReportDefinition
    const parameterDefs = (report.parametersJson as ParameterDef[] | undefined) ?? undefined
    const out = await executeReport(queryEngine, {
      dataset,
      definition,
      userFeatures: new Set(['*']),
      tenantId: report.tenantId,
      organizationId: report.organizationId,
      params,
      parameterDefs,
      aggregateDeps: { em, container },
    })
    console.log(`Report ${report.name} (${report.id})`)
    console.log(`  type: ${report.type}    dataset: ${report.datasetId}`)
    console.log(`  rows: ${out.rows.length}    total: ${out.total}    duration: ${out.meta.duration_ms}ms`)
    if (out.meta.truncated) console.log(`  truncated at ${out.meta.cap} groups/rows`)
    if (flags.json === true) {
      console.log(JSON.stringify({ rows: out.rows, meta: out.meta }, null, 2))
    } else {
      const preview = out.rows.slice(0, 10)
      if (preview.length > 0) {
        console.log('  first rows:')
        for (const row of preview) console.log('   ', JSON.stringify(row))
      }
      if (out.rows.length > preview.length) {
        console.log(`  …${out.rows.length - preview.length} more (pass --json for full output)`)
      }
    }
  },
}

function intFlag(flags: Record<string, string | boolean>, key: string, fallback: number): number {
  const raw = flags[key]
  const n = typeof raw === 'string' ? Number(raw) : NaN
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function kyselyOf(em: EntityManager): Kysely<any> {
  return (em as unknown as { getKysely: () => Kysely<any> }).getKysely()
}

const benchSeedCommand: ModuleCli = {
  command: 'bench:seed',
  async run(argv) {
    const { flags } = parseArgs(argv)
    const tenantId = typeof flags.tenant === 'string' ? flags.tenant : null
    const organizationId = typeof flags.org === 'string' ? flags.org : null
    if (!tenantId || !organizationId) {
      console.error('Usage: mercato reports bench:seed --tenant <id> --org <id> [--orders N] [--other-orders N] [--other-orgs N] [--lines N] [--batch N] [--reset]')
      process.exitCode = 1
      return
    }
    const container = await createRequestContainer()
    const db = kyselyOf((container.resolve('em') as EntityManager).fork())
    for (const statement of buildBenchResetStatements(tenantId)) await statement.execute(db)
    if (flags.reset === true) {
      console.log('reports bench:seed: removed seeded rows')
      return
    }
    const orders = intFlag(flags, 'orders', DEFAULT_BENCH_SEED.orders)
    const otherOrders = intFlag(flags, 'other-orders', DEFAULT_BENCH_SEED.otherOrders)
    const otherOrgs = Math.max(1, intFlag(flags, 'other-orgs', DEFAULT_BENCH_SEED.otherOrgs))
    const lines = intFlag(flags, 'lines', DEFAULT_BENCH_SEED.lines)
    const batchSize = Math.max(1, intFlag(flags, 'batch', DEFAULT_BENCH_SEED.batchSize))
    const started = Date.now()
    // Counted from the inserts: `on conflict do nothing` would otherwise hide rows that were never written.
    const inserted = { hot: 0, other: 0, lines: 0 }
    const insertedRows = (result: { numAffectedRows?: bigint }) => Number(result.numAffectedRows ?? 0)
    for (const batch of planSeedBatches(orders, batchSize)) {
      inserted.hot += insertedRows(await buildOrderSeedStatement({ tenantId, organizationId, otherOrgs, batch, hot: true }).execute(db))
      console.log(`  orders (hot org) ${batch.to}/${orders}, inserted ${inserted.hot}`)
    }
    for (const batch of planSeedBatches(otherOrders, batchSize)) {
      inserted.other += insertedRows(await buildOrderSeedStatement({ tenantId, organizationId, otherOrgs, batch, hot: false }).execute(db))
      console.log(`  orders (other orgs) ${batch.to}/${otherOrders}, inserted ${inserted.other}`)
    }
    if (orders > 0) {
      for (const batch of planSeedBatches(lines, batchSize)) {
        inserted.lines += insertedRows(await buildLineSeedStatement({ tenantId, organizationId, orders, batch }).execute(db))
        console.log(`  lines ${batch.to}/${lines}, inserted ${inserted.lines}`)
      }
    }
    await sql`analyze sales_orders`.execute(db)
    await sql`analyze sales_order_lines`.execute(db)
    const expectedLines = orders > 0 ? lines : 0
    const summary = `${inserted.hot}/${orders} hot-org orders, ${inserted.other}/${otherOrders} other-org orders, ${inserted.lines}/${expectedLines} lines`
    if (inserted.hot < orders || inserted.other < otherOrders || inserted.lines < expectedLines) {
      console.error(`reports bench:seed: incomplete, inserted ${summary}`)
      process.exitCode = 1
      return
    }
    console.log(`reports bench:seed: done in ${Math.round((Date.now() - started) / 1000)}s, inserted ${summary}`)
  },
}

const benchRunCommand: ModuleCli = {
  command: 'bench:run',
  async run(argv) {
    const { flags } = parseArgs(argv)
    const tenantId = typeof flags.tenant === 'string' ? flags.tenant : null
    const organizationId = typeof flags.org === 'string' ? flags.org : null
    if (!tenantId || !organizationId) {
      console.error('Usage: mercato reports bench:run --tenant <id> --org <id> [--runs N] [--only <reportId>] [--explain] [--json]')
      process.exitCode = 1
      return
    }
    const runs = Math.max(1, intFlag(flags, 'runs', 10))
    const only = typeof flags.only === 'string' ? flags.only : null
    const container = await createRequestContainer()
    const queryEngine = container.resolve('queryEngine') as QueryEngine
    const results: Array<Record<string, unknown>> = []
    for (const report of BENCH_REFERENCE_REPORTS) {
      if (only && report.id !== only) continue
      const dataset = await loadDataset(report.datasetId, new Set(['*']))
      if (!dataset) {
        console.error(`  ${report.id}: dataset '${report.datasetId}' not registered, skipped`)
        continue
      }
      const em = (container.resolve('em') as EntityManager).fork()
      const samples: number[] = []
      for (let i = 0; i < runs; i++) {
        const started = performance.now()
        await executeReport(queryEngine, {
          dataset,
          definition: report.definition,
          userFeatures: new Set(['*']),
          tenantId,
          organizationId,
          params: {},
          aggregateDeps: { em, container },
        })
        samples.push(performance.now() - started)
      }
      const timing = summarizeTimings(report, samples)
      const entry: Record<string, unknown> = { ...timing }
      if (flags.explain === true && report.definition.type !== 'flat_list') {
        const plan = await prepareAggregatePlan({ em, container }, {
          dataset,
          tenantId,
          organizationId,
          userFeatures: ['*'],
          filters: bindFiltersToParameters(report.definition.filters, new Map(), new Date()),
          ...buildAggregateShape(report.definition),
          timezone: 'UTC',
          timeoutMs: readAggregateTimeoutMs(),
        })
        const explained = await sql<Record<string, unknown>>`explain (analyze, buffers, format json) ${buildAggregateStatement(plan)}`
          .execute(kyselyOf(em))
        entry.explain = summarizeExplainAnalyze(explained.rows)
        if (flags.json === true) entry.plan = explained.rows
      }
      results.push(entry)
      const verdict = timing.withinBudget ? 'ok' : 'OVER BUDGET'
      console.log(`  ${report.id}: p50 ${timing.p50?.toFixed(1)}ms  p95 ${timing.p95?.toFixed(1)}ms  budget ${timing.budgetMs}ms  ${verdict}`)
      const explain = entry.explain as ReturnType<typeof summarizeExplainAnalyze> | undefined
      if (explain?.seqScans.length) {
        console.log(`    seq scans: ${explain.seqScans.map((s) => `${s.table} (${s.rows} rows)`).join(', ')}`)
      }
    }
    if (flags.json === true) console.log(JSON.stringify(results, null, 2))
    if (results.some((r) => r.withinBudget === false)) process.exitCode = 2
  },
}

export default [rebuildFoldersCommand, listDatasetsCommand, runReportCommand, benchSeedCommand, benchRunCommand]
