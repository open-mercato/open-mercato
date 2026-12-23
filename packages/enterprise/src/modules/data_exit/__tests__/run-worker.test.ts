import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import * as telemetry from '@open-mercato/shared/lib/telemetry/runtime'
import type { ModuleDataExitDeclaration } from '@open-mercato/shared/modules/data-exit'
import type { DataExitRun } from '../data/entities'
import { resolveDataExitConfig } from '../lib/config'
import type { DataExitManifest } from '../lib/manifest'
import type { PartStorage } from '../lib/partStorage'
import { buildDataExitPlan } from '../lib/planner'
import type { ExecutorCheckpoint } from '../lib/runExecutor'
import { processDataExitRun, retentionExpiry, type FinalStatus, type RunWorkerPorts } from '../lib/runWorker'
import { isAbandonedRun, isResumable } from '../lib/runStore'
import type { TableDescriptor } from '../lib/scope'
import { DataExitError, type SqlExecutor } from '../lib/tableJsonExporter'
import { OTHER, TENANT, makeDatabase, makeExec, tables, uuid, type Row } from './helpers/fake-db'
import { readZip } from './helpers/zip-reader'

type StoredPart = { seq: number; storageKey: string; sha256: string; sizeBytes: number }

type Harness = {
  run: DataExitRun
  stored: Map<string, string>
  parts: StoredPart[]
  checkpoint: ExecutorCheckpoint | null
  finals: Array<{ status: FinalStatus; errorCode?: string | null; resumable?: boolean }>
  retrying: string[]
  ports: RunWorkerPorts
  storage: Pick<PartStorage, 'upload' | 'open' | 'remove'>
  failSeal: (seq: number) => boolean
  cancelAfterBeats: number | null
  freeBytes: number
}

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-worker-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function makeRun(overrides: Partial<DataExitRun> = {}): DataExitRun {
  return {
    id: '99999999-9999-4999-8999-999999999999',
    tenantId: TENANT,
    organizationId: null,
    kind: 'scope',
    mode: 'encrypted',
    includeFiles: true,
    partSizeBytes: String(64 * 1024),
    moduleIds: null,
    status: 'queued',
    attempt: 0,
    resumable: false,
    cancelRequested: false,
    createdAt: new Date('2026-12-02T10:00:00Z'),
    updatedAt: new Date('2026-12-02T10:00:00Z'),
    ...overrides,
  } as DataExitRun
}

function makeHarness(runOverrides: Partial<DataExitRun> = {}): Harness {
  const db = makeDatabase()
  const plan = buildDataExitPlan({ tables, declarations: [], scope: { tenantId: TENANT, organizationId: null } })
  const harness = {
    run: makeRun(runOverrides),
    stored: new Map<string, string>(),
    parts: [] as StoredPart[],
    checkpoint: null as ExecutorCheckpoint | null,
    finals: [] as Harness['finals'],
    retrying: [] as string[],
    failSeal: () => false,
    cancelAfterBeats: null as number | null,
    freeBytes: Number.MAX_SAFE_INTEGER,
  } as Harness
  let beats = 0
  harness.storage = {
    async upload(runId, _scope, part) {
      const key = `${runId}/${part.fileName}`
      const target = path.join(root, `stored-${part.seq}.zip`)
      fs.copyFileSync(part.filePath, target)
      harness.stored.set(key, target)
      return key
    },
    async open(_scope, key) {
      return fs.createReadStream(harness.stored.get(key) as string)
    },
    async remove(_scope, key) {
      harness.stored.delete(key)
    },
  }
  harness.ports = {
    async claim() {
      const run = harness.run
      if (run.status !== 'queued' && run.status !== 'running') return { kind: 'skip', reason: 'not_runnable' }
      if (run.cancelRequested) {
        run.status = 'cancelled'
        return { kind: 'cancelled', run }
      }
      run.status = 'running'
      run.attempt += 1
      run.startedAt = run.startedAt ?? new Date('2026-12-02T10:01:00Z')
      return { kind: 'claimed', run }
    },
    async loadRuntime() {
      return {
        plan,
        exec: makeExec(db),
        strategyContext: () => {
          throw new Error('no strategies')
        },
        readAttachment: async () => Readable.from([randomBytes(20_000)]),
        encryptionMaps: async () => ({ maps: [] }),
      }
    },
    async ensureItems() {},
    async loadCheckpoint() {
      return harness.checkpoint ? JSON.parse(JSON.stringify(harness.checkpoint)) : null
    },
    async storeSeal(run, part, checkpoint) {
      const storageKey = await harness.storage.upload(run.id, { tenantId: run.tenantId, organizationId: run.organizationId ?? null }, part)
      if (harness.failSeal(part.seq)) throw new Error('worker killed')
      harness.parts.push({ seq: part.seq, storageKey, sha256: part.sha256, sizeBytes: part.sizeBytes })
      harness.checkpoint = JSON.parse(JSON.stringify(checkpoint))
    },
    async heartbeat() {
      beats++
      return harness.cancelAfterBeats !== null && beats > harness.cancelAfterBeats
    },
    async isCancelRequested() {
      return harness.run.cancelRequested
    },
    async markRetrying(_runId, errorCode) {
      harness.retrying.push(errorCode)
      harness.run.status = 'queued'
    },
    async finalize(_runId, input) {
      harness.finals.push({ status: input.status, errorCode: input.errorCode, resumable: input.resumable })
      harness.run.status = input.status
      harness.run.resumable = input.resumable ?? false
      return harness.run
    },
    async freeBytes() {
      return harness.freeBytes
    },
  }
  return harness
}

function deps(harness: Harness) {
  return {
    ports: harness.ports,
    config: { ...resolveDataExitConfig({}), workspaceDir: path.join(root, 'workspace') },
    heartbeatIntervalMs: 0,
  }
}

function readManifest(harness: Harness): DataExitManifest {
  const last = harness.parts[harness.parts.length - 1]
  const entry = readZip(harness.stored.get(last.storageKey) as string).find((candidate) => candidate.name === 'manifest.json')
  return JSON.parse((entry as { data: Buffer }).data.toString('utf8'))
}

function manifestTotals(manifest: DataExitManifest) {
  return {
    status: manifest.status,
    rows: manifest.modules.map((item) => [item.strategyId, item.rows]),
    files: manifest.files,
  }
}

describe('processDataExitRun', () => {
  it('runs to completion, uploads every part and finalizes with retention', async () => {
    const harness = makeHarness()
    const outcome = await processDataExitRun(harness.run.id, deps(harness))
    expect(outcome.outcome).toBe('completed')
    expect(harness.finals).toEqual([{ status: 'completed', errorCode: undefined, resumable: false }])
    expect(harness.parts.map((part) => part.seq)).toEqual(harness.parts.map((_, index) => index + 1))
    expect(fs.readdirSync(deps(harness).config.workspaceDir)).toEqual([])
  })

  it('resumes after a crash after part 2 with identical manifest totals', async () => {
    const baseline = makeHarness()
    await processDataExitRun(baseline.run.id, deps(baseline))
    const expected = manifestTotals(readManifest(baseline))

    const harness = makeHarness()
    harness.failSeal = (seq) => seq === 3
    await expect(processDataExitRun(harness.run.id, deps(harness))).rejects.toThrow('worker killed')
    expect(harness.retrying).toEqual(['internal_error'])
    expect(harness.parts).toHaveLength(2)
    harness.failSeal = () => false
    const outcome = await processDataExitRun(harness.run.id, deps(harness))
    expect(outcome.outcome).toBe('completed')
    expect(harness.run.attempt).toBe(2)
    expect(manifestTotals(readManifest(harness))).toEqual(expected)
    expect(harness.parts.map((part) => part.seq)).toEqual(baseline.parts.map((part) => part.seq))
  })

  it('fails as resumable after the last attempt', async () => {
    const harness = makeHarness({ attempt: 2 })
    harness.failSeal = () => true
    const outcome = await processDataExitRun(harness.run.id, deps(harness))
    expect(outcome).toEqual({ outcome: 'failed' })
    expect(harness.finals).toEqual([{ status: 'failed', errorCode: 'internal_error', resumable: true }])
  })

  it('refuses to start when the workspace has too little free space', async () => {
    const harness = makeHarness({ attempt: 2 })
    harness.freeBytes = 64 * 1024
    const outcome = await processDataExitRun(harness.run.id, deps(harness))
    expect(outcome).toEqual({ outcome: 'failed' })
    expect(harness.finals[0]).toMatchObject({ errorCode: 'workspace_insufficient' })
  })

  it('cancels between batches when the heartbeat reports a cancel request', async () => {
    const harness = makeHarness()
    harness.cancelAfterBeats = 1
    const outcome = await processDataExitRun(harness.run.id, deps(harness))
    expect(outcome.outcome).toBe('cancelled')
    expect(harness.finals).toEqual([{ status: 'cancelled', errorCode: undefined, resumable: true }])
  })

  it('reports heartbeat failures without letting telemetry interrupt the export', async () => {
    const harness = makeHarness()
    const failure = new Error('[internal] heartbeat unavailable')
    harness.ports.heartbeat = async () => { throw failure }
    const reportError = jest.fn(() => { throw new Error('[internal] telemetry unavailable') })
    const runtime = jest.spyOn(telemetry, 'getTelemetryRuntime').mockReturnValue({
      reportError,
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, work) => work(),
      recordHttpDuration() {},
      async shutdown() {},
    })
    try {
      await expect(processDataExitRun(harness.run.id, deps(harness))).resolves.toMatchObject({ outcome: 'completed' })
      expect(reportError).toHaveBeenCalledWith(failure, { module: 'data_exit', code: 'data_exit.heartbeat_failed' })
    } finally {
      runtime.mockRestore()
    }
  })

  it('stops without finalizing when another worker took over the run lease', async () => {
    const harness = makeHarness()
    harness.ports.heartbeat = async () => {
      throw new DataExitError('lease_lost')
    }
    const outcome = await processDataExitRun(harness.run.id, deps(harness))
    expect(outcome).toEqual({ outcome: 'skipped', reason: 'superseded' })
    expect(harness.finals).toEqual([])
    expect(harness.retrying).toEqual([])
  })

  it('does not retry or fail a run when a seal write is fenced by a newer lease', async () => {
    const harness = makeHarness()
    harness.ports.storeSeal = async () => {
      throw new DataExitError('lease_lost')
    }
    const outcome = await processDataExitRun(harness.run.id, deps(harness))
    expect(outcome).toEqual({ outcome: 'skipped', reason: 'superseded' })
    expect(harness.finals).toEqual([])
    expect(harness.retrying).toEqual([])
  })

  it('keeps the run alive with a background heartbeat while a part upload is slow', async () => {
    const harness = makeHarness()
    let beats = 0
    harness.ports.heartbeat = async () => {
      beats++
      return false
    }
    const upload = harness.storage.upload
    harness.storage.upload = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 120))
      return upload(...args)
    }
    const outcome = await processDataExitRun(harness.run.id, { ...deps(harness), heartbeatIntervalMs: 20 })
    expect(outcome.outcome).toBe('completed')
    expect(beats).toBeGreaterThanOrEqual(3)
  })

  it('finalizes a run cancelled before it started and skips runs that are not runnable', async () => {
    const cancelled = makeHarness({ cancelRequested: true })
    expect(await processDataExitRun(cancelled.run.id, deps(cancelled))).toEqual({ outcome: 'skipped', reason: 'cancelled' })
    expect(cancelled.run.status).toBe('cancelled')
    expect(cancelled.finals).toEqual([])
    const done = makeHarness({ status: 'completed' })
    expect(await processDataExitRun(done.run.id, deps(done))).toEqual({ outcome: 'skipped', reason: 'not_runnable' })
    expect(done.finals).toEqual([])
  })

  it('maps data exit errors to their code', async () => {
    const harness = makeHarness()
    harness.ports.loadRuntime = async () => {
      throw new DataExitError('encryption_key_unavailable')
    }
    await expect(processDataExitRun(harness.run.id, deps(harness))).rejects.toThrow()
    expect(harness.retrying).toEqual(['encryption_key_unavailable'])
  })

  describe('gdpr_return excludedTenantShared', () => {
    const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const deviceTable: TableDescriptor = {
      entityId: 'devices:user_device',
      moduleId: 'devices',
      tableName: 'user_devices',
      columns: ['id', 'tenant_id', 'organization_id', 'device_id', 'push_token'],
      primaryKey: ['id'],
      relations: [],
    }
    const noteTable: TableDescriptor = {
      entityId: 'notes:note',
      moduleId: 'notes',
      tableName: 'notes',
      columns: ['id', 'tenant_id', 'organization_id', 'body'],
      primaryKey: ['id'],
      relations: [],
    }
    const declarations: ModuleDataExitDeclaration[] = [
      {
        moduleId: 'devices',
        denyFields: { 'devices:user_device': ['push_token'] },
        gdprReturn: {
          entities: {
            'devices:user_device': { allowFields: ['id', 'organization_id', 'device_id'] },
          },
        },
      },
      {
        moduleId: 'notes',
        gdprReturn: {
          entities: {
            'notes:note': { allowFields: ['id', 'organization_id', 'body'] },
          },
        },
      },
    ]

    function makeOrgScopedExec(rowsByTable: Record<string, Row[]>): {
      queries: Array<{ sql: string; params: unknown[] }>
      exec: SqlExecutor
    } {
      const queries: Array<{ sql: string; params: unknown[] }> = []
      const exec: SqlExecutor = async (sql, params) => {
        queries.push({ sql, params: [...params] })
        const table = /from "(\w+)"/.exec(sql)?.[1]
        if (!table) return []
        const tableRows = rowsByTable[table] ?? []
        if (sql.startsWith('select count(*)::bigint as "count"')) {
          const tenantId = params[0]
          const count = tableRows.filter((row) => row.tenant_id === tenantId && row.organization_id === null).length
          return [{ count: String(count) }]
        }
        const tenantId = params[0]
        const orgId = params[1]
        const limit = params[params.length - 1] as number
        const after = params.length === 4 ? (params[2] as string) : null
        return tableRows
          .filter(
            (row) =>
              row.tenant_id === tenantId &&
              row.organization_id === orgId &&
              (after === null || String(row.id) > after),
          )
          .sort((left, right) => String(left.id).localeCompare(String(right.id)))
          .slice(0, limit)
      }
      return { queries, exec }
    }

    it('records runtime-accurate excludedTenantShared counts in gdpr_return worker manifest even when pre-run estimate is stale', async () => {
      const rowsByTable: Record<string, Row[]> = {
        user_devices: [
          { id: uuid(1), tenant_id: TENANT, organization_id: ORG_A, device_id: 'org-device', push_token: 'SECRET_1' },
          { id: uuid(2), tenant_id: TENANT, organization_id: null, device_id: 'shared-1', push_token: 'SECRET_2' },
          { id: uuid(3), tenant_id: OTHER, organization_id: null, device_id: 'other-tenant-shared', push_token: 'SECRET_3' },
        ],
        notes: [
          { id: uuid(10), tenant_id: TENANT, organization_id: ORG_A, body: 'note-1' },
        ],
      }
      const { exec } = makeOrgScopedExec(rowsByTable)
      const orgScope = { tenantId: TENANT, organizationId: ORG_A }
      const plan = buildDataExitPlan({
        tables: [deviceTable, noteTable],
        declarations,
        scope: orgScope,
        profile: 'gdpr_return',
        includeFiles: false,
      })

      // Simulate stale pre-run estimate showing 1 excluded row before a second null-org row arrives at runtime
      const harness = makeHarness({
        organizationId: ORG_A,
        mode: 'plain',
        includeFiles: false,
        checkpoint: { failedFiles: [], profile: 'gdpr_return' },
        estimate: {
          modules: [{ moduleId: 'devices', strategyId: 'table-json:devices:user_device', format: 'json', records: 1, files: 0, bytes: 512, exact: true }],
          totals: { records: 1, files: 0, bytes: 512 },
          estimatedParts: 1,
          computedAt: '2026-12-02T10:00:00.000Z',
        },
      })
      rowsByTable.user_devices.push({
        id: uuid(4),
        tenant_id: TENANT,
        organization_id: null,
        device_id: 'shared-2-added-at-runtime',
        push_token: 'SECRET_4',
      })
      harness.ports.loadRuntime = async () => ({
        plan,
        exec,
        decrypt: async (_entityId, row) => row,
        strategyContext: () => {
          throw new Error('no strategies')
        },
      })

      const outcome = await processDataExitRun(harness.run.id, deps(harness))
      expect(outcome.outcome).toBe('completed')
      expect(outcome.outcome === 'completed' && outcome.result?.manifest?.excludedTenantShared).toEqual({
        'devices:user_device': 2,
      })
      expect(readManifest(harness).excludedTenantShared).toEqual({
        'devices:user_device': 2,
      })
    })

    it('recomputes excludedTenantShared across all planned tables after a mid-run crash and resume', async () => {
      const rowsByTable: Record<string, Row[]> = {
        user_devices: [
          { id: uuid(1), tenant_id: TENANT, organization_id: ORG_A, device_id: 'org-device', push_token: 'SECRET_1' },
          { id: uuid(2), tenant_id: TENANT, organization_id: null, device_id: 'shared-1', push_token: 'SECRET_2' },
        ],
        notes: Array.from({ length: 120 }, (_, idx) => ({
          id: uuid(100 + idx),
          tenant_id: TENANT,
          organization_id: ORG_A,
          body: `${idx}-${randomBytes(450).toString('hex')}`,
        })),
      }
      const { exec } = makeOrgScopedExec(rowsByTable)
      const orgScope = { tenantId: TENANT, organizationId: ORG_A }
      const plan = buildDataExitPlan({
        tables: [deviceTable, noteTable],
        declarations,
        scope: orgScope,
        profile: 'gdpr_return',
        includeFiles: false,
      })
      const harness = makeHarness({
        organizationId: ORG_A,
        mode: 'plain',
        includeFiles: false,
        partSizeBytes: String(64 * 1024),
        checkpoint: { failedFiles: [], profile: 'gdpr_return' },
      })
      harness.ports.loadRuntime = async () => ({
        plan,
        exec,
        decrypt: async (_entityId, row) => row,
        strategyContext: () => {
          throw new Error('no strategies')
        },
      })
      harness.failSeal = (seq) => seq === 2

      await expect(processDataExitRun(harness.run.id, deps(harness))).rejects.toThrow('worker killed')
      expect(harness.parts).toHaveLength(1)

      harness.failSeal = () => false
      const resumed = await processDataExitRun(harness.run.id, deps(harness))
      expect(resumed.outcome).toBe('completed')
      expect(readManifest(harness).excludedTenantShared).toEqual({
        'devices:user_device': 1,
      })
    })

    it('fails closed in gdpr_return worker when the excludedTenantShared count query fails', async () => {
      const rowsByTable: Record<string, Row[]> = {
        user_devices: [
          { id: uuid(1), tenant_id: TENANT, organization_id: ORG_A, device_id: 'org-device', push_token: 'SECRET_1' },
          { id: uuid(2), tenant_id: TENANT, organization_id: null, device_id: 'shared-1', push_token: 'SECRET_2' },
        ],
      }
      const { exec } = makeOrgScopedExec(rowsByTable)
      const orgScope = { tenantId: TENANT, organizationId: ORG_A }
      const plan = buildDataExitPlan({
        tables: [deviceTable],
        declarations,
        scope: orgScope,
        profile: 'gdpr_return',
        includeFiles: false,
      })
      const harness = makeHarness({
        organizationId: ORG_A,
        mode: 'plain',
        includeFiles: false,
        checkpoint: { failedFiles: [], profile: 'gdpr_return' },
      })
      harness.ports.loadRuntime = async () => ({
        plan,
        exec: async (sql, params) => {
          if (sql.startsWith('select count')) throw new Error('tenant-shared count failed')
          return exec(sql, params)
        },
        decrypt: async (_entityId, row) => row,
        strategyContext: () => {
          throw new Error('no strategies')
        },
      })

      await expect(processDataExitRun(harness.run.id, deps(harness))).rejects.toThrow('tenant-shared count failed')
      expect(harness.retrying).toEqual(['internal_error'])
      expect(harness.finals).toEqual([])
    })

    it('preserves standard profile org-scoped worker behavior without extra tenant-shared count queries', async () => {
      const rowsByTable: Record<string, Row[]> = {
        user_devices: [
          { id: uuid(1), tenant_id: TENANT, organization_id: ORG_A, device_id: 'org-device', push_token: 'SECRET_1' },
          { id: uuid(2), tenant_id: TENANT, organization_id: null, device_id: 'shared-1', push_token: 'SECRET_2' },
        ],
      }
      const { queries, exec } = makeOrgScopedExec(rowsByTable)
      const orgScope = { tenantId: TENANT, organizationId: ORG_A }
      const plan = buildDataExitPlan({
        tables: [deviceTable],
        declarations,
        scope: orgScope,
        profile: 'standard',
        includeFiles: false,
      })
      const harness = makeHarness({
        organizationId: ORG_A,
        mode: 'encrypted',
        includeFiles: false,
      })
      harness.ports.loadRuntime = async () => ({
        plan,
        exec,
        strategyContext: () => {
          throw new Error('no strategies')
        },
      })

      const outcome = await processDataExitRun(harness.run.id, deps(harness))
      expect(outcome.outcome).toBe('completed')
      expect(readManifest(harness).excludedTenantShared).toEqual({})
      expect(queries.some((entry) => entry.sql.startsWith('select count'))).toBe(false)
    })
  })
})

describe('retentionExpiry', () => {
  it('uses hours for plain runs and days otherwise', () => {
    const config = resolveDataExitConfig({})
    const finishedAt = new Date('2026-12-02T00:00:00Z')
    expect(retentionExpiry(makeRun({ mode: 'plain' }), config, finishedAt).toISOString()).toBe('2026-12-04T00:00:00.000Z')
    expect(retentionExpiry(makeRun(), config, finishedAt).toISOString()).toBe('2026-12-09T00:00:00.000Z')
  })
})

describe('resumability', () => {
  const now = new Date('2026-12-02T12:00:00Z')

  it('treats a running run with a stale heartbeat as abandoned and resumable', () => {
    const stale = makeRun({ status: 'running', lastHeartbeatAt: new Date('2026-12-02T11:58:00Z') })
    expect(isAbandonedRun(stale, now)).toBe(true)
    expect(isResumable(stale, now)).toBe(true)
  })

  it('never resumes a live run or a finished one', () => {
    expect(isResumable(makeRun({ status: 'running', lastHeartbeatAt: new Date('2026-12-02T11:59:30Z') }), now)).toBe(false)
    expect(isResumable(makeRun({ status: 'completed', resumable: true }), now)).toBe(false)
    expect(isResumable(makeRun({ status: 'failed', resumable: false }), now)).toBe(false)
    expect(isResumable(makeRun({ status: 'failed', resumable: true }), now)).toBe(true)
    expect(isResumable(makeRun({ status: 'cancelled', resumable: true }), now)).toBe(true)
  })
})
