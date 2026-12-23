import { ApmCollector } from '../lib/collector'
import { loadApmConfig } from '../lib/config'
import { ApmFlusher } from '../lib/flusher'
import type { ApmStorage, ApmWindowPayload } from '../lib/storage/types'

const RAM_BUDGET_BYTES = 16 * 1024 * 1024
const RING_BUDGET_BYTES = 4 * 1024 * 1024

describe('Enterprise APM Phase 4: memory ceiling and prolonged fail-open outage soak', () => {
  it('stays well within the 16 MB tracked RAM ceiling at maximum cardinality (500 routes, 1000 tenants, 250 signals, 5 ring windows)', async () => {
    let nowMs = Date.parse('2026-12-20T12:00:00.000Z')
    const config = loadApmConfig({
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
    })
    const collector = new ApmCollector({ config, role: 'server', now: () => nowMs })

    // Saturate all cardinality caps (500 routes, 1000 tenants, 250 signals) + overflow
    for (let r = 0; r < 550; r += 1) {
      collector.recordHttp({
        method: 'GET',
        route: `/api/module/resource-${r}`,
        moduleId: 'catalog',
        status: r % 50 === 0 ? 500 : 200,
        durationMs: 25 + (r % 200),
        wallStartEpochMs: nowMs,
        tenantId: `${String(r).padStart(8, '0')}-1111-1111-1111-111111111111`,
      })
    }
    for (let t = 550; t < 1050; t += 1) {
      collector.recordJob({
        queueName: 'sync',
        attemptNumber: 1,
        durationMs: 40,
        outcome: 'ok',
        tenantId: `${String(t).padStart(8, '0')}-1111-1111-1111-111111111111`,
      })
    }
    for (let s = 0; s < 280; s += 1) {
      collector.recordMetric({
        kind: 'gauge',
        name: `om.db.pool.connections`,
        value: s % 20,
        labels: { pool: `pool-${s}`, state: 'used' },
      })
    }

    const activeBytes = collector.estimateActiveMemoryBytes()
    expect(activeBytes).toBeLessThanOrEqual(8 * 1024 * 1024)

    // Simulate prolonged > 7.5 min outage (12 consecutive minutes) with failing storage
    let dbDown = true
    const written: ApmWindowPayload[] = []
    const storage: ApmStorage = {
      getIsolationState: () => 'ready',
      hasSharedClusterWarning: () => false,
      isClusterIdentityVerified: () => true,
      verifyIsolation: async () => ({
        ok: true,
        sharedClusterWarning: false,
        clusterIdentity: 'distinct',
        clusterIdentityVerified: true,
      }),
      migrate: async () => ({ appliedVersions: [], lockAcquired: true }),
      writeWindow: async (payload) => {
        if (dbDown) throw new Error('APM DB outage')
        written.push(payload)
        return { conflictDroppedRows: 0 }
      },
      upsertHeartbeat: async () => undefined,
      markInstanceStopped: async () => undefined,
      runMaintenance: async () => ({ lockAcquired: true, partitionsCreated: 0, partitionsDropped: 0 }),
      probe: async () => ({
        configured: true,
        ok: !dbDown,
        latencyMs: 2,
        isolationState: 'ready',
        clusterIdentityVerified: true,
        partitionHorizonDays: 3,
      }),
      queryOverview: async () => {
        throw new Error('unused')
      },
      close: async () => undefined,
    }

    const flusher = new ApmFlusher({
      collector,
      storage,
      autoMigrate: false,
      now: () => nowMs,
      random: () => 0.5,
    })

    for (let minute = 0; minute < 12; minute += 1) {
      collector.recordHttp({
        method: 'GET',
        route: `/api/soak/${minute}`,
        status: 200,
        durationMs: 30,
        wallStartEpochMs: nowMs,
      })
      await flusher.rotateAndFlush(nowMs)
      if (flusher.isBreakerOpen() && minute >= 3) {
        // Trigger failed probes so backoff progresses to 300s ceiling
        await flusher.runIndependentProbe()
      }
      nowMs += 60_000
    }

    expect(flusher.isBreakerOpen()).toBe(true)
    expect(flusher.getCurrentBackoffMs()).toBe(300_000)
    expect(flusher.getRingSize()).toBeLessThanOrEqual(5)
    expect(flusher.getRingBytes()).toBeLessThanOrEqual(RING_BUDGET_BYTES)
    expect(collector.estimateActiveMemoryBytes() + flusher.getRingBytes()).toBeLessThanOrEqual(
      RAM_BUDGET_BYTES,
    )

    // Recovery after outage drains ring buffer cleanly
    dbDown = false
    const recovered = await flusher.runIndependentProbe()
    expect(recovered).toBe(true)
    expect(flusher.isBreakerOpen()).toBe(false)
    expect(flusher.getRingSize()).toBe(0)
    expect(written.length).toBeGreaterThan(0)
    await flusher.shutdown()
  })
})
