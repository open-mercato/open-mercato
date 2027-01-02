import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import * as telemetry from '@open-mercato/shared/lib/telemetry/runtime'
import type { DataExitContext, DataExitStrategy, ModuleDataExitDeclaration } from '@open-mercato/shared/modules/data-exit'
import { DATA_EXIT_BATCH_SIZE } from '../lib/constants'
import { buildDataExitPlan } from '../lib/planner'
import { countExcludedTenantShared, executeDataExit, type ExecutorCheckpoint, type ExecutorDeps } from '../lib/runExecutor'
import type { TableDescriptor } from '../lib/scope'
import { DataExitError, type SqlExecutor } from '../lib/tableJsonExporter'
import type { SealedPart } from '../lib/zipPartWriter'
import { readZip } from './helpers/zip-reader'
import { OTHER, TENANT, makeDatabase, makeExec, tables, uuid, type Row } from './helpers/fake-db'

let workspace: string
let outDir: string

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-exec-'))
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-out-'))
})

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true })
  fs.rmSync(outDir, { recursive: true, force: true })
})

function fileBytes(id: string): Buffer {
  return Buffer.alloc(20_000, id.charCodeAt(id.length - 1))
}

function baseDeps(db: Record<string, Row[]>, sealed: SealedPart[], extra: Partial<ExecutorDeps> = {}): ExecutorDeps {
  return {
    exec: makeExec(db),
    strategyContext: () => {
      throw new Error('no strategies')
    },
    readAttachment: async (row) => Readable.from([fileBytes(row.id)]),
    onSeal: async (part) => {
      const target = path.join(outDir, part.fileName)
      fs.copyFileSync(part.filePath, target)
      fs.rmSync(part.filePath)
      sealed.push({ ...part, filePath: target })
    },
    ...extra,
  }
}

function collectRows(parts: SealedPart[]): { notes: string[]; files: string[]; manifest: Record<string, unknown> | null } {
  const notes: string[] = []
  const files: string[] = []
  let manifest: Record<string, unknown> | null = null
  for (const part of parts) {
    for (const entry of readZip(part.filePath)) {
      if (entry.name.startsWith('modules/notes/')) {
        for (const line of entry.data.toString('utf8').split('\n').filter(Boolean)) notes.push(JSON.parse(line).id)
      } else if (/^files\/[0-9a-f-]{36}$/.test(entry.name)) {
        files.push(entry.name.slice('files/'.length))
      } else if (entry.name === 'manifest.json') {
        manifest = JSON.parse(entry.data.toString('utf8'))
      }
    }
  }
  return { notes, files, manifest }
}

const scope = { tenantId: TENANT, organizationId: null }
const randomFiles = { readAttachment: async (row: { file_size: number }) => Readable.from([crypto.randomBytes(row.file_size)]) }

describe('executeDataExit', () => {
  it('exports every scoped row and file once, across capped standalone parts', async () => {
    const db = makeDatabase()
    const sealed: SealedPart[] = []
    const plan = buildDataExitPlan({ tables, declarations: [], scope })
    const result = await executeDataExit(
      { runId: 'run-a', scope, mode: 'encrypted', includeFiles: true, partSizeBytes: 64 * 1024, plan, workspaceDir: workspace },
      baseDeps(db, sealed, { ...randomFiles, encryptionMaps: async () => ({ maps: [] }) }),
    )
    expect(result.status).toBe('completed')
    const { notes, files, manifest } = collectRows(sealed)
    const expectedNotes = db.notes.filter((row) => row.tenant_id === TENANT).length
    expect(notes).toHaveLength(expectedNotes)
    expect(new Set(notes).size).toBe(expectedNotes)
    expect(new Set(files)).toEqual(new Set(db.attachments.map((row) => row.id as string)))
    expect(files).toHaveLength(db.attachments.length)
    expect(sealed.length).toBeGreaterThan(2)
    for (const part of sealed) if (!part.oversize) expect(part.sizeBytes).toBeLessThanOrEqual(64 * 1024)
    expect(manifest).toMatchObject({ status: 'complete', files: { ok: 6, failed: [] } })
    const lastNames = readZip(sealed[sealed.length - 1].filePath).map((entry) => entry.name)
    expect(lastNames).toEqual(expect.arrayContaining(['manifest.json', 'index.json', 'encryption/maps.json']))
  })

  it('resumes after a crash from the last sealed part without duplicating or losing data', async () => {
    const db = makeDatabase()
    const plan = buildDataExitPlan({ tables, declarations: [], scope })
    const sealed: SealedPart[] = []
    let checkpoint: ExecutorCheckpoint | null = null
    let seals = 0
    await expect(
      executeDataExit(
        { runId: 'run-b', scope, mode: 'encrypted', includeFiles: true, partSizeBytes: 64 * 1024, plan, workspaceDir: workspace },
        baseDeps(db, sealed, {
          ...randomFiles,
          onSeal: async (part, state) => {
            seals++
            if (seals === 3) throw new Error('worker killed')
            const target = path.join(outDir, part.fileName)
            fs.copyFileSync(part.filePath, target)
            fs.rmSync(part.filePath)
            sealed.push({ ...part, filePath: target })
            checkpoint = state
          },
        }),
      ),
    ).rejects.toThrow('worker killed')
    expect(sealed).toHaveLength(2)
    const result = await executeDataExit(
      { runId: 'run-b', scope, mode: 'encrypted', includeFiles: true, partSizeBytes: 64 * 1024, plan, workspaceDir: workspace, resume: checkpoint },
      baseDeps(db, sealed, randomFiles),
    )
    expect(result.status).toBe('completed')
    expect(sealed.map((part) => part.seq)).toEqual(sealed.map((_, index) => index + 1))
    const { notes, files, manifest } = collectRows(sealed)
    const expectedNotes = db.notes.filter((row) => row.tenant_id === TENANT).length
    expect(new Set(notes).size).toBe(expectedNotes)
    expect(notes).toHaveLength(expectedNotes)
    expect(files).toHaveLength(db.attachments.length)
    const manifestRows = (manifest?.modules as Array<{ strategyId: string; rows: number }>).find((item) => item.strategyId === 'table-json:notes:note')
    expect(manifestRows?.rows).toBe(expectedNotes)
  })

  it('preserves plain export projection diagnostics across a sealed checkpoint and resume', async () => {
    const db = {
      notes: Array.from({ length: DATA_EXIT_BATCH_SIZE + 1 }, (_, index) => ({
        id: uuid(index + 1),
        tenant_id: TENANT,
        body: `note ${index + 1}`,
        metadata: index === 0 ? { label: 'visible', internal_detail: 'omitted' } : { label: 'visible' },
      })),
    }
    const plan = buildDataExitPlan({
      tables: [{ ...tables[0], columns: [...tables[0].columns, 'metadata'] }],
      declarations: [{
        moduleId: 'notes',
        gdprReturn: {
          entities: {
            'notes:note': {
              allowFields: ['id', 'body'],
              allowNestedPaths: { metadata: ['label'] },
              dynamicNestedColumns: ['metadata'],
              resolveDynamicNestedPaths: async ({ row }) => row.id === uuid(1)
                ? { unresolved: { target: 'notes:unclassified', reason: 'unclassified_custom_entity_doc' } }
                : null,
            },
          },
        },
      }],
      scope,
      mode: 'plain',
    })
    expect(plan.unresolvedSources).toEqual([])
    const sealed: SealedPart[] = []
    const input = {
      runId: 'run-plain-projection-resume', scope, mode: 'plain' as const, includeFiles: false,
      partSizeBytes: 64 * 1024, plan, workspaceDir: workspace,
    }
    let checkpoint: ExecutorCheckpoint | null = null
    let checks = 0
    const deps = baseDeps(db, sealed, { decrypt: async (_entityId, row) => row })
    const cancelled = await executeDataExit(input, {
      ...deps,
      isCancelled: async () => ++checks === 2,
      onSeal: async (part, state) => {
        await deps.onSeal(part, state)
        checkpoint = JSON.parse(JSON.stringify(state)) as ExecutorCheckpoint
      },
    })
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.totals.records).toBe(DATA_EXIT_BATCH_SIZE)
    expect(sealed).toHaveLength(1)
    if (!checkpoint) throw new Error('[internal] Expected a plain export checkpoint')

    const resumed = await executeDataExit({ ...input, resume: checkpoint }, deps)
    expect(resumed.status).toBe('incomplete')
    expect(resumed.manifest).toMatchObject({
      status: 'incomplete',
      unresolvedSources: [{
        kind: 'entity_projection',
        moduleId: 'notes',
        target: 'notes:unclassified',
        reason: 'unclassified_custom_entity_doc',
      }],
      omittedColumns: { 'notes:note': ['tenant_id'] },
      omittedNestedPaths: { 'notes:note': ['metadata.internal_detail'] },
    })
    expect(checkpoint).toMatchObject({
      runtimeUnresolvedSources: resumed.manifest?.unresolvedSources,
      runtimeOmittedColumns: { 'notes:note': ['tenant_id'] },
      runtimeOmittedNestedPaths: { 'notes:note': ['metadata.internal_detail'] },
    })
    expect(collectRows(sealed).notes).toEqual(db.notes.map((row) => row.id))
  })

  it.each([
    { label: 'oversize parts', partSizeBytes: 64 * 1024, fileSize: 80_000 },
    { label: 'shared parts', partSizeBytes: 250 * 1024, fileSize: 100_000 },
  ])('never duplicates or drops rows, files or file metadata when crashing at any seal ($label)', async ({ partSizeBytes, fileSize }) => {
    const plan = buildDataExitPlan({ tables, declarations: [], scope })
    const baseline: SealedPart[] = []
    await executeDataExit(
      { runId: 'run-base', scope, mode: 'encrypted', includeFiles: true, partSizeBytes, plan, workspaceDir: workspace },
      baseDeps(makeDatabase({ fileSize }), baseline, randomFiles),
    )
    const sealCount = baseline.length
    expect(sealCount).toBeGreaterThan(3)
    const expectedRows = new Map<string, number>()
    for (const part of baseline) for (const entry of readZip(part.filePath)) {
      if (entry.name.endsWith('.jsonl')) expectedRows.set(entry.name.split('/')[1], (expectedRows.get(entry.name.split('/')[1]) ?? 0) + entry.data.toString('utf8').split('\n').filter(Boolean).length)
    }
    for (let crashAt = 1; crashAt < sealCount; crashAt++) {
      const db = makeDatabase({ fileSize })
      const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-crash-'))
      const sealed: SealedPart[] = []
      let checkpoint: ExecutorCheckpoint | null = null
      let seals = 0
      const persist = async (part: SealedPart, state: ExecutorCheckpoint) => {
        const target = path.join(runDir, part.fileName)
        fs.copyFileSync(part.filePath, target)
        fs.rmSync(part.filePath)
        sealed.push({ ...part, filePath: target })
        checkpoint = JSON.parse(JSON.stringify(state))
      }
      await expect(
        executeDataExit(
          { runId: `run-${crashAt}`, scope, mode: 'encrypted', includeFiles: true, partSizeBytes, plan, workspaceDir: workspace },
          baseDeps(db, sealed, {
            ...randomFiles,
            onSeal: async (part, state) => {
              seals++
              if (seals === crashAt + 1) throw new Error('worker killed')
              await persist(part, state)
            },
          }),
        ),
      ).rejects.toThrow('worker killed')
      const result = await executeDataExit(
        { runId: `run-${crashAt}`, scope, mode: 'encrypted', includeFiles: true, partSizeBytes, plan, workspaceDir: workspace, resume: checkpoint },
        baseDeps(db, sealed, { ...randomFiles, onSeal: persist }),
      )
      expect(result.status).toBe('completed')
      const rowIds = new Map<string, string[]>()
      const fileEntries: string[] = []
      const metadataEntries: string[] = []
      let manifest: { modules: Array<{ strategyId: string; rows: number }>; files: { ok: number } } | null = null
      for (const part of sealed) for (const entry of readZip(part.filePath)) {
        if (entry.name.endsWith('.jsonl')) {
          const key = entry.name.split('/')[1]
          const ids = rowIds.get(key) ?? []
          for (const line of entry.data.toString('utf8').split('\n').filter(Boolean)) ids.push(JSON.parse(line).id)
          rowIds.set(key, ids)
        } else if (/^files\/[0-9a-f-]{36}$/.test(entry.name)) fileEntries.push(entry.name)
        else if (/^files\/[0-9a-f-]{36}\.json$/.test(entry.name)) metadataEntries.push(entry.name.replace(/\.json$/, ''))
        else if (entry.name === 'manifest.json') manifest = JSON.parse(entry.data.toString('utf8'))
      }
      for (const [key, ids] of rowIds) {
        expect({ crashAt, key, rows: ids.length }).toEqual({ crashAt, key, rows: new Set(ids).size })
        expect({ crashAt, key, rows: ids.length }).toEqual({ crashAt, key, rows: expectedRows.get(key) })
      }
      expect({ crashAt, files: fileEntries.length }).toEqual({ crashAt, files: 6 })
      expect(new Set(fileEntries).size).toBe(6)
      expect(metadataEntries.sort()).toEqual([...fileEntries].sort())
      expect(manifest?.files.ok).toBe(6)
      const attachmentState = result.items.find((item) => item.strategyId === 'table-json:attachments:attachment')
      expect({ crashAt, filesDone: attachmentState?.filesDone }).toEqual({ crashAt, filesDone: 6 })
      fs.rmSync(runDir, { recursive: true, force: true })
    }
  })

  it('stops between batches when cancellation is requested and keeps sealed parts', async () => {
    const db = makeDatabase()
    const plan = buildDataExitPlan({ tables, declarations: [], scope })
    const sealed: SealedPart[] = []
    let checks = 0
    const result = await executeDataExit(
      { runId: 'run-c', scope, mode: 'encrypted', includeFiles: false, partSizeBytes: 64 * 1024, plan, workspaceDir: workspace },
      baseDeps(db, sealed, { isCancelled: async () => ++checks > 2 }),
    )
    expect(result.status).toBe('cancelled')
    expect(result.manifest).toBeNull()
  })

  it('preserves counters and cursor when cancelling with a buffered table batch', async () => {
    const db = makeDatabase()
    for (let index = 2601; index <= 3800; index++) {
      db.notes.push({ id: uuid(index), tenant_id: TENANT, body: 'small note' })
    }
    const expected = db.notes.filter((row) => row.tenant_id === TENANT)
    for (const row of expected.slice(0, 2 * DATA_EXIT_BATCH_SIZE)) row.body = 'x'.repeat(9000)
    const plan = buildDataExitPlan({ tables, declarations: [], scope, moduleIds: ['notes'] })
    const sealed: SealedPart[] = []
    const input = {
      runId: 'run-buffered', scope, mode: 'encrypted' as const, includeFiles: false,
      partSizeBytes: 64 * 1024, plan, workspaceDir: workspace,
    }
    let checkpoint: ExecutorCheckpoint | null = null
    let checks = 0
    const storePart = baseDeps(db, sealed).onSeal
    const cancelled = await executeDataExit(input, baseDeps(db, sealed, {
      isCancelled: async () => {
        if (++checks !== 4) return false
        expect(sealed).toHaveLength(1)
        return true
      },
      onSeal: async (part, state) => {
        await storePart(part, state)
        checkpoint = state
      },
    }))
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.totals.records).toBe(3 * DATA_EXIT_BATCH_SIZE)
    expect(sealed.length).toBeGreaterThan(1)
    expect(checkpoint).toMatchObject({ items: cancelled.items })
    if (!checkpoint) throw new Error('[internal] Expected a cancellation checkpoint')

    const resumed = await executeDataExit({ ...input, resume: checkpoint }, baseDeps(db, sealed))
    const { notes } = collectRows(sealed)
    expect(notes.sort()).toEqual(expected.map((row) => String(row.id)).sort())
    expect(resumed.totals.records).toBe(expected.length)
    expect(resumed.manifest?.modules).toMatchObject([{ rows: expected.length }])
  })

  it.each([2, 3])('recovers all files when seal %i fails in a multi-file strategy', async (failAt) => {
    const records = [
      { file: 'alpha.jsonl', id: 'alpha-1' },
      { file: 'beta.jsonl', id: 'beta-1' },
      { file: 'alpha.jsonl', id: 'alpha-2' },
    ]
    const strategy: DataExitStrategy = {
      id: 'notes.multi',
      entities: ['notes:note'],
      estimate: async () => ({ records: records.length, exact: true }),
      export: async function* ({ cursor }) {
        for (const [index, record] of records.entries()) {
          if (index < Number(cursor ?? 0)) continue
          yield { file: record.file, records: [{ id: record.id, payload: 'x'.repeat(90_000) }], cursor: index + 1 }
        }
      },
    }
    const plan = buildDataExitPlan({ tables, declarations: [{ moduleId: 'notes', strategies: [strategy] }], scope, moduleIds: ['notes'] })
    const input = {
      runId: 'multi-file',
      scope,
      mode: 'encrypted' as const,
      includeFiles: false,
      partSizeBytes: 64 * 1024,
      plan,
      workspaceDir: workspace,
    }
    const sealed: SealedPart[] = []
    const deps = baseDeps(makeDatabase(), sealed, { strategyContext: (_item, cursor) => ({ cursor }) as DataExitContext })
    let checkpoint: ExecutorCheckpoint | undefined
    await expect(executeDataExit(input, {
      ...deps,
      onSeal: async (part, state) => {
        if (part.seq === failAt) throw new Error('seal failed')
        await deps.onSeal(part, state)
        checkpoint = state
      },
    })).rejects.toThrow('seal failed')
    expect(checkpoint?.items[0].cursor).toBe(failAt - 1)
    const result = await executeDataExit({ ...input, resume: checkpoint }, deps)
    expect(result.status).toBe('completed')
    const exported = sealed.flatMap((part) => readZip(part.filePath))
      .filter((entry) => entry.name.startsWith('modules/notes/'))
      .map((entry) => JSON.parse(entry.data.toString('utf8')).id)
    expect(exported).toEqual(records.map((record) => record.id))
    expect(result.items[0].recordsDone).toBe(records.length)
  })

  it('marks the run incomplete when a strategy fails and continues with other items', async () => {
    const db = makeDatabase()
    const failing: DataExitStrategy = {
      id: 'notes.broken',
      entities: ['notes:note'],
      estimate: async () => ({ records: 0, exact: true }),
      export: async function* () {
        yield { file: 'broken.jsonl', records: [{ id: 1 }], cursor: 1 }
        throw new Error('boom')
      },
    }
    const plan = buildDataExitPlan({ tables, declarations: [{ moduleId: 'notes', strategies: [failing] }], scope })
    const sealed: SealedPart[] = []
    const reportError = jest.fn(() => { throw new Error('telemetry unavailable') })
    const reporter = jest.spyOn(telemetry, 'getTelemetryRuntime').mockReturnValue({ reportError } as unknown as telemetry.TelemetryRuntime)
    const result = await executeDataExit(
      { runId: 'run-d', scope, mode: 'encrypted', includeFiles: true, partSizeBytes: 64 * 1024, plan, workspaceDir: workspace },
      baseDeps(db, sealed, { strategyContext: () => ({}) as DataExitContext }),
    ).finally(() => reporter.mockRestore())
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'data_exit.strategy_failed' }))
    expect(result.status).toBe('incomplete')
    expect(result.items.find((item) => item.strategyId === 'notes.broken')).toMatchObject({ status: 'failed', errorCode: 'strategy_failed' })
    expect(collectRows(sealed).files).toHaveLength(6)
  })

  it('lists missing attachment files in the manifest and ends incomplete', async () => {
    const db = makeDatabase()
    const plan = buildDataExitPlan({ tables, declarations: [], scope })
    const sealed: SealedPart[] = []
    const result = await executeDataExit(
      { runId: 'run-e', scope, mode: 'encrypted', includeFiles: true, partSizeBytes: 64 * 1024, plan, workspaceDir: workspace },
      baseDeps(db, sealed, {
        readAttachment: async (row) => {
          if (row.id === uuid(100001)) throw new Error('missing object')
          return Readable.from([fileBytes(row.id)])
        },
      }),
    )
    expect(result.status).toBe('incomplete')
    expect(result.manifest?.files.failed).toEqual([{ attachmentId: uuid(100001), reason: 'unreadable' }])
  })
})

describe('executeDataExit excludedTenantShared', () => {
  const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

  const deviceTable: TableDescriptor = {
    entityId: 'devices:user_device',
    moduleId: 'devices',
    tableName: 'user_devices',
    columns: ['id', 'tenant_id', 'organization_id', 'device_id', 'push_token'],
    primaryKey: ['id'],
    relations: [],
  }
  const sharedOptInTable: TableDescriptor = {
    entityId: 'catalog:catalog_price_kind',
    moduleId: 'catalog',
    tableName: 'catalog_price_kinds',
    columns: ['id', 'tenant_id', 'organization_id', 'code'],
    primaryKey: ['id'],
    relations: [],
  }
  const childTable: TableDescriptor = {
    entityId: 'devices:user_device_tag',
    moduleId: 'devices',
    tableName: 'user_device_tags',
    columns: ['id', 'device_row_id', 'label'],
    primaryKey: ['id'],
    relations: [{ fkColumns: ['device_row_id'], targetTable: 'user_devices', targetColumns: ['id'] }],
  }
  const zeroSharedTable: TableDescriptor = {
    entityId: 'notes:note',
    moduleId: 'notes',
    tableName: 'notes',
    columns: ['id', 'tenant_id', 'organization_id', 'body'],
    primaryKey: ['id'],
    relations: [],
  }
  const credentialTable: TableDescriptor = {
    entityId: 'auth:session',
    moduleId: 'auth',
    tableName: 'sessions',
    columns: ['id', 'tenant_id', 'organization_id', 'token'],
    primaryKey: ['id'],
    relations: [],
  }
  const unprojectedTable: TableDescriptor = {
    entityId: 'legacy:opaque_item',
    moduleId: 'legacy',
    tableName: 'opaque_items',
    columns: ['id', 'tenant_id', 'organization_id', 'payload'],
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
          'devices:user_device_tag': { allowFields: ['id', 'device_row_id', 'label'] },
        },
      },
    },
    {
      moduleId: 'catalog',
      includeTenantSharedRowsInOrgScope: true,
      gdprReturn: {
        entities: {
          'catalog:catalog_price_kind': { allowFields: ['id', 'organization_id', 'code'] },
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

  function makeScopedDb(): {
    rows: Record<string, Row[]>
    queries: Array<{ sql: string; params: unknown[] }>
    exec: SqlExecutor
  } {
    const rows: Record<string, Row[]> = {
      user_devices: [
        { id: uuid(1), tenant_id: TENANT, organization_id: ORG_A, device_id: 'dev-org-a', push_token: 'SECRET_ORG_A' },
        { id: uuid(2), tenant_id: TENANT, organization_id: ORG_B, device_id: 'dev-org-b', push_token: 'SECRET_ORG_B' },
        { id: uuid(3), tenant_id: TENANT, organization_id: null, device_id: 'dev-shared-1', push_token: 'SECRET_SHARED_1' },
        { id: uuid(4), tenant_id: TENANT, organization_id: null, device_id: 'dev-shared-2', push_token: 'SECRET_SHARED_2' },
        { id: uuid(5), tenant_id: OTHER, organization_id: null, device_id: 'dev-other-tenant', push_token: 'SECRET_OTHER' },
      ],
      user_device_tags: [
        { id: uuid(11), device_row_id: uuid(1), label: 'tag-org-a' },
        { id: uuid(12), device_row_id: uuid(3), label: 'tag-shared-1' },
        { id: uuid(13), device_row_id: uuid(5), label: 'tag-other-tenant' },
      ],
      catalog_price_kinds: [
        { id: uuid(21), tenant_id: TENANT, organization_id: ORG_A, code: 'retail' },
        { id: uuid(22), tenant_id: TENANT, organization_id: null, code: 'global-shared' },
      ],
      notes: [
        { id: uuid(31), tenant_id: TENANT, organization_id: ORG_A, body: 'hello' },
      ],
    }
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const exec: SqlExecutor = async (sql, params) => {
      queries.push({ sql, params: [...params] })
      const table = /from "(\w+)"/.exec(sql)?.[1]
      if (!table) return []
      const tableRows = rows[table] ?? []

      if (sql.startsWith('select count(*)::bigint as "count"')) {
        if (table === 'user_device_tags' && sql.includes('join "user_devices" "p0"')) {
          const tenantId = params[0]
          const count = tableRows.filter((tag) => {
            const parent = rows.user_devices.find((device) => device.id === tag.device_row_id)
            return parent?.tenant_id === tenantId && parent?.organization_id === null
          }).length
          return [{ count: String(count) }]
        }
        const tenantId = params[0]
        const count = tableRows.filter((row) => row.tenant_id === tenantId && row.organization_id === null).length
        return [{ count: String(count) }]
      }

      if (table === 'user_device_tags' && sql.includes('join "user_devices" "p0"')) {
        const tenantId = params[0]
        const includeOrg = sql.includes('"p0"."organization_id" = ?')
        const orgId = includeOrg ? params[1] : null
        return tableRows.filter((tag) => {
          const parent = rows.user_devices.find((device) => device.id === tag.device_row_id)
          if (!parent || parent.tenant_id !== tenantId) return false
          return includeOrg ? parent.organization_id === orgId : true
        })
      }

      const tenantId = params[0]
      if (sql.includes('or "t"."organization_id" is null')) {
        const orgId = params[1]
        return tableRows.filter((row) => row.tenant_id === tenantId && (row.organization_id === orgId || row.organization_id === null))
      }
      if (sql.includes('"t"."organization_id" = ?')) {
        const orgId = params[1]
        return tableRows.filter((row) => row.tenant_id === tenantId && row.organization_id === orgId)
      }
      return tableRows.filter((row) => row.tenant_id === tenantId)
    }
    return { rows, queries, exec }
  }

  it('records runtime excludedTenantShared counts in gdpr_return org scope using the scoped null-org predicate', async () => {
    const orgScope = { tenantId: TENANT, organizationId: ORG_A }
    const plan = buildDataExitPlan({
      tables: [deviceTable, childTable, sharedOptInTable, zeroSharedTable, credentialTable, unprojectedTable],
      declarations,
      scope: orgScope,
      profile: 'gdpr_return',
      includeFiles: false,
    })
    const { queries, exec } = makeScopedDb()
    const sealed: SealedPart[] = []
    const result = await executeDataExit(
      {
        runId: 'run-gdpr-shared',
        scope: orgScope,
        mode: 'plain',
        profile: 'gdpr_return',
        includeFiles: false,
        partSizeBytes: 256 * 1024,
        plan,
        workspaceDir: workspace,
      },
      {
        ...baseDeps({}, sealed),
        exec,
        decrypt: async (_entityId, row) => row,
      },
    )

    // Unprojected table makes status incomplete, while excludedTenantShared is still accurately populated
    expect(result.status).toBe('incomplete')
    expect(result.manifest?.excludedTenantShared).toEqual({
      'devices:user_device': 2,
      'devices:user_device_tag': 1,
    })

    // Manifest in ZIP matches returned manifest and leaks no secrets
    const manifestEntry = readZip(sealed[sealed.length - 1].filePath).find((entry) => entry.name === 'manifest.json')
    const manifestText = manifestEntry!.data.toString('utf8')
    expect(JSON.parse(manifestText).excludedTenantShared).toEqual({
      'devices:user_device': 2,
      'devices:user_device_tag': 1,
    })
    expect(manifestText).not.toContain('SECRET_SHARED_1')
    expect(manifestText).not.toContain('SECRET_OTHER')

    // Opted-in, credential, and unprojected tables were never queried for excluded tenant-shared counts
    const sharedCountQueries = queries.filter((entry) => entry.sql.startsWith('select count(*)::bigint as "count"'))
    expect(sharedCountQueries.map((entry) => entry.sql)).toEqual([
      'select count(*)::bigint as "count" from "user_devices" "t" where "t"."tenant_id" = ? and "t"."organization_id" is null',
      'select count(*)::bigint as "count" from "user_device_tags" "t" join "user_devices" "p0" on "p0"."id" = "t"."device_row_id" where "p0"."tenant_id" = ? and "p0"."organization_id" is null',
      'select count(*)::bigint as "count" from "notes" "t" where "t"."tenant_id" = ? and "t"."organization_id" is null',
    ])
    for (const query of sharedCountQueries) {
      expect(query.params).toEqual([TENANT])
    }
    expect(queries.some((entry) => entry.sql.includes('"sessions"') || entry.sql.includes('"opaque_items"'))).toBe(false)

    // Verify exported JSONL rows match exclusion/opt-in boundaries
    const zipEntries = sealed.flatMap((part) => readZip(part.filePath))
    const exportedDevices = zipEntries
      .filter((entry) => entry.name === 'modules/devices/user_device.jsonl')
      .flatMap((entry) => entry.data.toString('utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)))
    expect(exportedDevices.map((row) => row.device_id)).toEqual(['dev-org-a'])
    const exportedPriceKinds = zipEntries
      .filter((entry) => entry.name === 'modules/catalog/catalog_price_kind.jsonl')
      .flatMap((entry) => entry.data.toString('utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)))
    expect(exportedPriceKinds.map((row) => row.code)).toEqual(['retail', 'global-shared'])
  })

  it('keeps excludedTenantShared empty and skips null-org count queries in tenant-scoped gdpr_return', async () => {
    const tenantScope = { tenantId: TENANT, organizationId: null }
    const plan = buildDataExitPlan({
      tables: [deviceTable, sharedOptInTable],
      declarations,
      scope: tenantScope,
      profile: 'gdpr_return',
      includeFiles: false,
    })
    const { queries, exec } = makeScopedDb()
    const sealed: SealedPart[] = []
    const result = await executeDataExit(
      {
        runId: 'run-gdpr-tenant',
        scope: tenantScope,
        mode: 'plain',
        profile: 'gdpr_return',
        includeFiles: false,
        partSizeBytes: 256 * 1024,
        plan,
        workspaceDir: workspace,
      },
      {
        ...baseDeps({}, sealed),
        exec,
        decrypt: async (_entityId, row) => row,
      },
    )

    expect(result.status).toBe('completed')
    expect(result.manifest?.excludedTenantShared).toEqual({})
    expect(queries.some((entry) => entry.sql.startsWith('select count'))).toBe(false)
  })

  it('preserves standard profile behavior without running extra tenant-shared count queries', async () => {
    const orgScope = { tenantId: TENANT, organizationId: ORG_A }
    const plan = buildDataExitPlan({
      tables: [deviceTable],
      declarations,
      scope: orgScope,
      profile: 'standard',
      includeFiles: false,
    })
    const { queries, exec } = makeScopedDb()
    const sealed: SealedPart[] = []
    const result = await executeDataExit(
      {
        runId: 'run-standard-org',
        scope: orgScope,
        mode: 'encrypted',
        includeFiles: false,
        partSizeBytes: 256 * 1024,
        plan,
        workspaceDir: workspace,
      },
      {
        ...baseDeps({}, sealed),
        exec,
      },
    )

    expect(result.status).toBe('completed')
    expect(result.manifest?.excludedTenantShared).toEqual({})
    expect(queries.some((entry) => entry.sql.startsWith('select count'))).toBe(false)

    // Explicit caller-provided excludedTenantShared remains honored
    const explicitSealed: SealedPart[] = []
    const explicit = await executeDataExit(
      {
        runId: 'run-standard-explicit',
        scope: orgScope,
        mode: 'encrypted',
        includeFiles: false,
        partSizeBytes: 256 * 1024,
        plan,
        workspaceDir: workspace,
        excludedTenantShared: { 'devices:user_device': 9 },
      },
      {
        ...baseDeps({}, explicitSealed),
        exec,
      },
    )
    expect(explicit.manifest?.excludedTenantShared).toEqual({ 'devices:user_device': 9 })
  })

  it('fails closed when a tenant-shared count query errors or returns an invalid count in gdpr_return', async () => {
    const orgScope = { tenantId: TENANT, organizationId: ORG_A }
    const plan = buildDataExitPlan({
      tables: [deviceTable],
      declarations,
      scope: orgScope,
      profile: 'gdpr_return',
      includeFiles: false,
    })
    const sealed: SealedPart[] = []
    const { exec } = makeScopedDb()

    await expect(
      executeDataExit(
        {
          runId: 'run-gdpr-count-error',
          scope: orgScope,
          mode: 'plain',
          profile: 'gdpr_return',
          includeFiles: false,
          partSizeBytes: 256 * 1024,
          plan,
          workspaceDir: workspace,
        },
        {
          ...baseDeps({}, sealed),
          exec: async (sql, params) => {
            if (sql.startsWith('select count')) throw new Error('db connection dropped')
            return exec(sql, params)
          },
          decrypt: async (_entityId, row) => row,
        },
      ),
    ).rejects.toThrow('db connection dropped')
    expect(sealed).toEqual([])

    await expect(
      countExcludedTenantShared({
        exec: async () => [{ count: '-1' }],
        plan,
        scope: orgScope,
      }),
    ).rejects.toThrow(DataExitError)

    await expect(
      countExcludedTenantShared({
        exec: async () => [{ count: 'not-a-number' }],
        plan,
        scope: orgScope,
      }),
    ).rejects.toThrow(DataExitError)
  })

  it('aborts cleanly if cancellation is requested during excludedTenantShared counting', async () => {
    const orgScope = { tenantId: TENANT, organizationId: ORG_A }
    const plan = buildDataExitPlan({
      tables: [deviceTable],
      declarations,
      scope: orgScope,
      profile: 'gdpr_return',
      includeFiles: false,
    })
    const { exec } = makeScopedDb()
    const sealed: SealedPart[] = []
    let cancelChecks = 0
    const result = await executeDataExit(
      {
        runId: 'run-gdpr-cancel-count',
        scope: orgScope,
        mode: 'plain',
        profile: 'gdpr_return',
        includeFiles: false,
        partSizeBytes: 256 * 1024,
        plan,
        workspaceDir: workspace,
      },
      {
        ...baseDeps({}, sealed),
        exec,
        decrypt: async (_entityId, row) => row,
        isCancelled: async () => ++cancelChecks >= 2,
      },
    )

    expect(result.status).toBe('cancelled')
    expect(result.manifest).toBeNull()
  })
})
