// Phase 0 microbenchmarks (poc/apm-phase0 branch only). Run after
// `yarn workspace @open-mercato/telemetry build`:
//   node packages/telemetry/scripts/bench-apm-phase0.mjs
import { randomUUID } from 'node:crypto'
import { createTenantHealthAggregate } from '../dist/perf/tenant-health.js'
import { createApmCollector } from '../dist/perf/apm-collector.js'
import { APM_DEFAULTS } from '../dist/perf/apm-config.js'

function bench(label, iterations, fn) {
  for (let index = 0; index < Math.min(iterations, 50_000); index += 1) fn(index)
  const startedAt = process.hrtime.bigint()
  for (let index = 0; index < iterations; index += 1) fn(index)
  const elapsedNs = Number(process.hrtime.bigint() - startedAt)
  return { label, iterations, nsPerOp: Math.round((elapsedNs / iterations) * 10) / 10 }
}

const results = []
for (const tenants of [5, 50, 500, 1000, 5000]) {
  const ids = Array.from({ length: tenants }, () => randomUUID())
  const aggregate = createTenantHealthAggregate(1000)
  const result = bench(`tenant-health record, ${tenants} tenants (cap 1000)`, 2_000_000, (index) => {
    aggregate.record(ids[index % tenants], (index % 900) + 3, (index % 300) + 1, index % 97 === 0 ? 500 : 200, index % 40)
  })
  results.push({ ...result, series: aggregate.size(), overflowHits: aggregate.overflowHits(), approxBytes: aggregate.approxBytes() })
}

const collector = createApmCollector({ ...APM_DEFAULTS })
const statements = Array.from({ length: 800 }, (_, index) => `select "t${index}".* from "table_${index % 120}" as "t${index}" where "t${index}"."id" = $1 and "t${index}"."tenant_id" in ($2, $3, $4) limit ${index}`)
results.push(bench('collector queryFinished (LRU cache, 800 distinct texts)', 1_000_000, (index) => {
  collector.poolObserver.queryFinished(null, statements[index % statements.length], 0, (index % 50) + 0.5, false)
}))
const noCache = createApmCollector({ ...APM_DEFAULTS, fingerprintCacheSize: 0 })
results.push(bench('collector queryFinished (no cache, 800 distinct texts)', 300_000, (index) => {
  noCache.poolObserver.queryFinished(null, statements[index % statements.length], 0, (index % 50) + 0.5, false)
}))
results.push(bench('collector metricObserver (1 label, 16 values)', 2_000_000, (index) => {
  collector.metricObserver({ kind: 'counter', name: `om.custom.metric_${index % 20}`, value: 1, labels: { kind: `v${index % 16}` } })
}))
const stats = collector.stats()
results.push({ label: 'collector stats', ...stats })
console.log(JSON.stringify(results, null, 2))
