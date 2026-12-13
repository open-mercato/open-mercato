// Phase 0 microbenchmarks (poc/apm-phase0 branch only). Run after
// `yarn workspace @open-mercato/telemetry build`:
//   node packages/telemetry/scripts/bench-apm-phase0.mjs
import { randomUUID } from 'node:crypto'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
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
async function benchAsync(label, iterations, fn) {
  for (let index = 0; index < Math.min(iterations, 50_000); index += 1) await fn(index)
  const startedAt = process.hrtime.bigint()
  for (let index = 0; index < iterations; index += 1) await fn(index)
  const elapsedNs = Number(process.hrtime.bigint() - startedAt)
  return { label, iterations, nsPerOp: Math.round((elapsedNs / iterations) * 10) / 10 }
}

function observeRequest(target, index, tenantId) {
  return runInOwnedRequestScope(() => {
    const handle = target.requestObserver.startRequest()
    const status = index % 97 === 0 ? 500 : index % 53 === 0 ? 409 : 200
    handle?.finish('GET', `/api/route_${index % 40}`, status, tenantId)
  })
}

const requestIterations = 500_000
const requestBaseline = createApmCollector({ ...APM_DEFAULTS, tenantHealth: false })
results.push(await benchAsync('collector request finish, Tenant Health off', requestIterations, (index) => {
  observeRequest(requestBaseline, index, null)
}))
const withoutTenant = createApmCollector({ ...APM_DEFAULTS })
results.push(await benchAsync('collector request finish, Tenant Health on, no tenant', requestIterations, (index) => {
  observeRequest(withoutTenant, index, null)
}))
for (const tenants of [400, 1000]) {
  const ids = Array.from({ length: tenants }, () => randomUUID())
  const tenantCollector = createApmCollector({ ...APM_DEFAULTS })
  const result = await benchAsync(`collector request finish, Tenant Health on, ${tenants} tenants (cap ${APM_DEFAULTS.maxTenants})`, requestIterations, (index) => {
    observeRequest(tenantCollector, index, ids[index % tenants])
  })
  const windowStats = tenantCollector.stats()
  const rotateStartedAt = process.hrtime.bigint()
  const batch = tenantCollector.rotate(Date.now(), false, { droppedRows: 0, droppedSamples: 0, flushFailures: 0, breakerOpenMs: 0, pendingBytes: 0 }, 0)
  const rotateMs = Number(process.hrtime.bigint() - rotateStartedAt) / 1e6
  results.push({
    ...result,
    tenants: windowStats.tenants,
    tenantOverflowHits: windowStats.tenantOverflowHits,
    windowBytes: windowStats.windowBytes,
    rotateMs: Math.round(rotateMs * 100) / 100,
    batchRows: batch.buckets.length,
    tenantRows: batch.buckets.filter((row) => row.signalType === 'tenant').length,
    batchBytes: batch.bytes,
  })
}
const baselineWindow = requestBaseline.stats()
const baselineRotateStartedAt = process.hrtime.bigint()
const baselineBatch = requestBaseline.rotate(Date.now(), false, { droppedRows: 0, droppedSamples: 0, flushFailures: 0, breakerOpenMs: 0, pendingBytes: 0 }, 0)
results.push({
  label: 'collector rotate, Tenant Health off (same 40 routes)',
  windowBytes: baselineWindow.windowBytes,
  rotateMs: Math.round((Number(process.hrtime.bigint() - baselineRotateStartedAt) / 1e6) * 100) / 100,
  batchRows: baselineBatch.buckets.length,
  batchBytes: baselineBatch.bytes,
})

const stats = collector.stats()
results.push({ label: 'collector stats', ...stats })
console.log(JSON.stringify(results, null, 2))
