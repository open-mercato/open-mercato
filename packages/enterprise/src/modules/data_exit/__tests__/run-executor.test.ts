import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { DataExitStrategy } from '@open-mercato/shared/modules/data-exit'
import { buildDataExitPlan } from '../lib/planner'
import { executeDataExit, type ExecutorCheckpoint, type ExecutorDeps } from '../lib/runExecutor'
import type { TableDescriptor } from '../lib/scope'
import type { SqlExecutor } from '../lib/tableJsonExporter'
import type { SealedPart } from '../lib/zipPartWriter'
import { readZip } from './helpers/zip-reader'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

type Row = Record<string, unknown>

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

function makeDatabase(): Record<string, Row[]> {
  const notes: Row[] = []
  for (let index = 1; index <= 2600; index++) {
    notes.push({ id: uuid(index), tenant_id: index % 10 === 0 ? OTHER : TENANT, body: `note ${index} `.repeat(8) })
  }
  const attachments: Row[] = []
  for (let index = 1; index <= 6; index++) {
    attachments.push({
      id: uuid(100000 + index),
      tenant_id: TENANT,
      organization_id: null,
      partition_code: 'privateAttachments',
      file_name: `f${index}.bin`,
      mime_type: 'application/octet-stream',
      file_size: 20_000,
      storage_driver: 'local',
      storage_path: `p/${index}`,
      entity_id: null,
      record_id: null,
      created_at: null,
    })
  }
  return { notes, attachments }
}

function makeExec(db: Record<string, Row[]>): SqlExecutor {
  return async (sql, params) => {
    const table = /from "(\w+)"/.exec(sql)?.[1]
    if (!table || !db[table]) return []
    if (sql.includes('"id" in (')) {
      const ids = new Set(params.slice(1) as string[])
      return db[table].filter((row) => row.tenant_id === params[0] && ids.has(row.id as string))
    }
    if (sql.startsWith('select count')) return [{ count: db[table].filter((row) => row.tenant_id === params[0]).length }]
    const limit = params[params.length - 1] as number
    const after = params.length === 3 ? (params[1] as string) : null
    return db[table]
      .filter((row) => row.tenant_id === params[0] && (after === null || (row.id as string) > after))
      .sort((left, right) => String(left.id).localeCompare(String(right.id)))
      .slice(0, limit)
  }
}

const tables: TableDescriptor[] = [
  { entityId: 'notes:note', moduleId: 'notes', tableName: 'notes', columns: ['id', 'tenant_id', 'body'], primaryKey: ['id'], relations: [] },
  {
    entityId: 'attachments:attachment',
    moduleId: 'attachments',
    tableName: 'attachments',
    columns: ['id', 'tenant_id', 'organization_id', 'partition_code', 'file_name', 'mime_type', 'file_size', 'storage_driver', 'storage_path'],
    primaryKey: ['id'],
    relations: [],
  },
]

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

describe('executeDataExit', () => {
  it('exports every scoped row and file once, across capped standalone parts', async () => {
    const db = makeDatabase()
    const sealed: SealedPart[] = []
    const plan = buildDataExitPlan({ tables, declarations: [], scope })
    const result = await executeDataExit(
      { runId: 'run-a', scope, mode: 'encrypted', includeFiles: true, partSizeBytes: 64 * 1024, plan, workspaceDir: workspace },
      baseDeps(db, sealed, { encryptionMaps: async () => ({ maps: [] }) }),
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
      baseDeps(db, sealed),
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
    const result = await executeDataExit(
      { runId: 'run-d', scope, mode: 'encrypted', includeFiles: true, partSizeBytes: 64 * 1024, plan, workspaceDir: workspace },
      baseDeps(db, sealed, { strategyContext: () => ({}) as never }),
    )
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
