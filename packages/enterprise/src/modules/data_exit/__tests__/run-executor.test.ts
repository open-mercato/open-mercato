import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import * as telemetry from '@open-mercato/shared/lib/telemetry/runtime'
import type { DataExitContext, DataExitStrategy } from '@open-mercato/shared/modules/data-exit'
import { DATA_EXIT_BATCH_SIZE } from '../lib/constants'
import { buildDataExitPlan } from '../lib/planner'
import { executeDataExit, type ExecutorCheckpoint, type ExecutorDeps } from '../lib/runExecutor'
import type { SealedPart } from '../lib/zipPartWriter'
import { readZip } from './helpers/zip-reader'
import { TENANT, makeDatabase, makeExec, tables, uuid, type Row } from './helpers/fake-db'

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
