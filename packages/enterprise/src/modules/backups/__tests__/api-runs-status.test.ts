import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { BackupRun } from '../data/entities'
import { generateX25519Identity, identityToRecipient } from '../lib/engine/crypto'

const mockAuth: Record<string, unknown> = {
  sub: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  orgId: null as string | null,
  isApiKey: false,
}

let mockMessages: Record<string, string> = {}
let mockIsLiveSuperAdmin = true
let mockContainer: Record<string, unknown> = {}

jest.mock('@open-mercato/core/modules/auth/lib/installationSuperAdmin', () => ({
  isLiveInstallationSuperAdmin: jest.fn(async () => mockIsLiveSuperAdmin),
  isNonInteractiveOrDelegatedPrincipal: jest.fn((auth: Record<string, unknown>) =>
    Boolean(auth.isImpersonating || auth.delegated),
  ),
  resolveActorTenantId: jest.fn((auth: Record<string, unknown>) =>
    typeof auth.tenantId === 'string' ? auth.tenantId : null,
  ),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => mockAuth),
  getAuthFromCookies: jest.fn(async () => mockAuth),
}))
jest.mock('@open-mercato/shared/lib/di/request-scope', () => ({
  getRequestScopeContainer: jest.fn(() => mockContainer),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => mockMessages[_key] ?? fallback ?? _key,
  })),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({
    ok: true,
    modifiedPayload: {},
    runAfterSuccess: async () => undefined,
  })),
}))
jest.mock('../lib/runService', () => {
  const actual = jest.requireActual('../lib/runService')
  return {
    ...actual,
    enqueueBackupRun: jest.fn().mockResolvedValue(undefined),
  }
})

import { resolveBackupConfig } from '../lib/config'
import { backupTargetFingerprint } from '../lib/storageTarget'
import polish from '../i18n/pl.json'
import { GET as getRuns, POST as postRun } from '../api/runs/route'
import { DELETE as deleteRun } from '../api/runs/[id]/route'
import { GET as getManifest } from '../api/runs/[id]/manifest/route'
import { GET as getStatus } from '../api/status/route'
import { enqueueBackupRun } from '../lib/runService'

const mockCreateProgressJob = jest.fn(async () => ({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }))

function buildMockEm(rows: BackupRun[]) {
  const list = [...rows]
  let seq = 1
  const em = {
    fork: () => em,
    create: (_entity: unknown, data: Partial<BackupRun>) =>
      Object.assign(new BackupRun(), {
        id: data.id ?? `99999999-9999-4999-8999-${String(seq++).padStart(12, '0')}`,
        createdAt: new Date(),
        updatedAt: new Date(),
        resumable: false,
        verifyStatus: 'none',
        ...data,
      }),
    persist: (row: BackupRun) => {
      list.push(row)
    },
    flush: async () => undefined,
    find: async (_entity: unknown, where: { status?: string | { $in?: string[] } } = {}) => {
      if (typeof where.status === 'string') return list.filter((r) => r.status === where.status)
      if (where.status && typeof where.status === 'object' && Array.isArray(where.status.$in)) {
        return list.filter((r) => where.status && typeof where.status === 'object' && where.status.$in?.includes(r.status))
      }
      return [...list]
    },
    findOne: async (_entity: unknown, where: { id?: string; status?: string; verifyStatus?: string } = {}) => {
      const filtered = list.filter((r) => {
        if (where.id && r.id !== where.id) return false
        if (where.status && r.status !== where.status) return false
        if (where.verifyStatus && r.verifyStatus !== where.verifyStatus) return false
        return true
      })
      filtered.sort((a, b) => (b.finishedAt?.getTime() ?? b.createdAt.getTime()) - (a.finishedAt?.getTime() ?? a.createdAt.getTime()))
      return filtered[0] ?? null
    },
    list,
  }
  return em as unknown as EntityManager & { list: BackupRun[] }
}

describe('backups status & runs API', () => {
  const originalEnv = { ...process.env }
  let tempDir: string
  let recipientsFile: string
  let outputDir: string
  let workspaceDir: string

  beforeEach(async () => {
    jest.clearAllMocks()
    mockMessages = {}
    mockIsLiveSuperAdmin = true
    delete mockAuth.isImpersonating
    tempDir = await mkdtemp(join(tmpdir(), 'om-backups-api-'))
    await chmod(tempDir, 0o700)
    const id = await generateX25519Identity()
    const recipient = await identityToRecipient(id)
    recipientsFile = join(tempDir, 'recipients.txt')
    await writeFile(recipientsFile, `${recipient}\n`, { mode: 0o600 })
    outputDir = join(tempDir, 'output')
    workspaceDir = join(tempDir, 'workspace')
  })

  afterEach(async () => {
    process.env = { ...originalEnv }
    await rm(tempDir, { recursive: true, force: true })
  })

  function wireContainer(em: EntityManager, allowed = true) {
    mockContainer = {
      resolve: (name: string, opts?: { allowUnregistered?: boolean }) => {
        if (name === 'em') return em
        if (name === 'rbacService') {
          return { userHasAllFeatures: async () => allowed }
        }
        if (name === 'progressService') {
          return {
            createJob: mockCreateProgressJob,
            failJob: async () => undefined,
          }
        }
        if (opts?.allowUnregistered) return undefined
        return undefined
      },
    }
  }

  it('returns 404 for a deleted manifest even after the storage target is removed', async () => {
    delete process.env.OM_BACKUP_OUTPUT_DIR
    delete process.env.OM_BACKUP_S3_BUCKET
    const id = '11111111-1111-4111-8111-111111111111'
    wireContainer(buildMockEm([Object.assign(new BackupRun(), {
      id,
      status: 'deleted',
      storagePrefix: id,
    })]))

    const response = await getManifest(new Request(`http://localhost/api/backups/runs/${id}/manifest`), {
      params: { id },
    })
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ code: 'manifest_not_found' })
  })

  it.each([
    'invalid',
    Buffer.from(JSON.stringify({ createdAt: '2026-12-07T04:00:00.000Z', id: '-'.repeat(36) })).toString('base64url'),
  ])('returns a localized field message for an invalid cursor (%s)', async (cursor) => {
    mockMessages = polish
    wireContainer(buildMockEm([]))
    const response = await getRuns(new Request(`http://localhost/api/backups/runs?cursor=${cursor}`))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      code: 'validation_failed',
      fieldErrors: { cursor: [polish['backups.errors.invalid_cursor']] },
    })
  })

  it('queues S3 deletion for the recovery worker and retains the reservation when enqueue fails', async () => {
    process.env.OM_BACKUP_RECIPIENTS_FILE = recipientsFile
    process.env.OM_BACKUP_WORKSPACE = workspaceDir
    process.env.OM_BACKUP_SOURCE_SERVICE = 'mercato'
    process.env.OM_BACKUP_S3_BUCKET = 'fixture-backups'
    process.env.OM_BACKUP_S3_ACCESS_KEY_ID = 'fixture-key'
    process.env.OM_BACKUP_S3_SECRET_ACCESS_KEY = 'fixture-secret'
    const id = '11111111-1111-4111-8111-111111111111'
    const { target } = await resolveBackupConfig()
    if (!target) throw new Error('[internal] Missing fixture backup target')
    const run = Object.assign(new BackupRun(), {
      id,
      engineBackupId: id,
      storageTargetFingerprint: backupTargetFingerprint(target),
      status: 'failed',
      resumable: true,
      storagePrefix: id,
    })
    wireContainer(buildMockEm([run]))
    jest.mocked(enqueueBackupRun).mockRejectedValueOnce(new Error('queue unavailable'))
    const request = () => deleteRun(new Request(`http://localhost/api/backups/runs/${id}`, { method: 'DELETE' }), {
      params: { id },
    })

    expect((await request()).status).toBe(503)
    const deletionId = run.deletionClaim?.id
    expect(typeof deletionId).toBe('string')
    const accepted = await request()
    expect(accepted.status).toBe(202)
    expect(await accepted.json()).toMatchObject({ id, status: 'deletion_queued' })
    expect(enqueueBackupRun).toHaveBeenLastCalledWith(expect.objectContaining({ runId: id, deletionId }))
    expect(run).toMatchObject({ status: 'failed', deletionClaim: { id: deletionId, workerOwned: true } })
  })

  it('returns 412 when unconfigured on POST /api/backups/runs', async () => {
    delete process.env.OM_BACKUP_RECIPIENTS_FILE
    delete process.env.OM_BACKUP_OUTPUT_DIR
    delete process.env.OM_BACKUP_S3_BUCKET
    delete process.env.OM_BACKUP_WORKSPACE
    const em = buildMockEm([])
    wireContainer(em)

    const res = await postRun(new Request('http://localhost/api/backups/runs', { method: 'POST', body: '{}' }))
    expect(res.status).toBe(412)
    const body = await res.json()
    expect(body.code).toBe('backup_not_configured')
    expect(body.missing).toContain('OM_BACKUP_RECIPIENTS_FILE')
  })

  it('returns 409 single-flight when another run has a fresh heartbeat', async () => {
    process.env.OM_BACKUP_RECIPIENTS_FILE = recipientsFile
    process.env.OM_BACKUP_OUTPUT_DIR = outputDir
    process.env.OM_BACKUP_WORKSPACE = workspaceDir
    process.env.OM_BACKUP_SOURCE_SERVICE = 'mercato'

    const running = Object.assign(new BackupRun(), {
      id: '11111111-1111-4111-8111-111111111111',
      status: 'running',
      trigger: 'manual',
      startedAt: new Date(),
      lastHeartbeatAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      resumable: false,
      verifyStatus: 'none',
    })
    const em = buildMockEm([running])
    wireContainer(em)

    const res = await postRun(new Request('http://localhost/api/backups/runs', { method: 'POST', body: '{}' }))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe('backup_running')
    expect(body.activeRunId).toBe(running.id)
  })

  it('queues a manual backup without publishing shared progress metadata', async () => {
    process.env.OM_BACKUP_RECIPIENTS_FILE = recipientsFile
    process.env.OM_BACKUP_OUTPUT_DIR = outputDir
    process.env.OM_BACKUP_WORKSPACE = workspaceDir
    process.env.OM_BACKUP_SOURCE_SERVICE = 'mercato'

    const em = buildMockEm([])
    wireContainer(em)

    const res = await postRun(
      new Request('http://localhost/api/backups/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'Pre-deploy backup' }),
      }),
    )
    expect(res.status).toBe(202)
    const body = await res.json()
    expect(body.runId).toMatch(/^[a-f0-9-]{36}$/)
    expect(body.progressJobId).toBeNull()
    expect(mockCreateProgressJob).not.toHaveBeenCalled()
    expect(enqueueBackupRun).toHaveBeenCalledWith(expect.not.objectContaining({ progressJobId: expect.any(String) }))
    expect(enqueueBackupRun).toHaveBeenCalledTimes(1)
  })

  it('refuses DELETE on the newest completed backup with 409', async () => {
    process.env.OM_BACKUP_RECIPIENTS_FILE = recipientsFile
    process.env.OM_BACKUP_OUTPUT_DIR = outputDir
    process.env.OM_BACKUP_WORKSPACE = workspaceDir
    process.env.OM_BACKUP_SOURCE_SERVICE = 'mercato'

    const newest = Object.assign(new BackupRun(), {
      id: '22222222-2222-4222-8222-222222222222',
      status: 'completed',
      trigger: 'schedule',
      finishedAt: new Date('2026-12-07T02:00:00.000Z'),
      createdAt: new Date('2026-12-07T02:00:00.000Z'),
      updatedAt: new Date('2026-12-07T02:00:00.000Z'),
      resumable: false,
      verifyStatus: 'passed',
    })
    const em = buildMockEm([newest])
    wireContainer(em)

    const res = await deleteRun(
      new Request(`http://localhost/api/backups/runs/${newest.id}`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: newest.id }) },
    )
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe('cannot_delete_newest_completed')
  })

  it('preserves a stored archive in history if its target is unavailable during deletion', async () => {
    delete process.env.OM_BACKUP_OUTPUT_DIR
    delete process.env.OM_BACKUP_S3_BUCKET
    const archived = Object.assign(new BackupRun(), {
      id: '22222222-2222-4222-8222-222222222222',
      status: 'failed',
      trigger: 'schedule',
      storagePrefix: 'archive/partial',
      resumable: true,
    })
    wireContainer(buildMockEm([archived]))

    const response = await deleteRun(
      new Request(`http://localhost/api/backups/runs/${archived.id}`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: archived.id }) },
    )

    expect(response.status).toBe(412)
    expect(await response.json()).toMatchObject({ code: 'backup_not_configured' })
    expect(archived).toMatchObject({ status: 'failed', storagePrefix: 'archive/partial', resumable: true })
  })

  it('returns 403 on GET /api/backups/status when caller lacks backups.view', async () => {
    const em = buildMockEm([])
    wireContainer(em, false)

    const res = await getStatus(new Request('http://localhost/api/backups/status'))
    expect(res.status).toBe(403)
  })

  it('returns 403 when caller is not a live installation superadmin or is impersonated', async () => {
    const em = buildMockEm([])
    wireContainer(em, true)

    mockIsLiveSuperAdmin = false
    const nonSuperRes = await getStatus(new Request('http://localhost/api/backups/status'))
    expect(nonSuperRes.status).toBe(403)

    mockIsLiveSuperAdmin = true
    mockAuth.isImpersonating = true
    const impersonatedRes = await getStatus(new Request('http://localhost/api/backups/status'))
    expect(impersonatedRes.status).toBe(403)
  })

  it('rejects unknown fields on POST /api/backups/runs and rolls back pending run if enqueue fails', async () => {
    process.env.OM_BACKUP_RECIPIENTS_FILE = recipientsFile
    process.env.OM_BACKUP_OUTPUT_DIR = outputDir
    process.env.OM_BACKUP_WORKSPACE = workspaceDir
    process.env.OM_BACKUP_SOURCE_SERVICE = 'mercato'
    const em = buildMockEm([])
    wireContainer(em, true)

    const strictRes = await postRun(
      new Request('http://localhost/api/backups/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'ok', tenantId: 'injected' }),
      }),
    )
    expect(strictRes.status).toBe(400)

    ;(enqueueBackupRun as jest.Mock).mockRejectedValueOnce(new Error('redis down'))
    const enqueueErrRes = await postRun(
      new Request('http://localhost/api/backups/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'will rollback' }),
      }),
    )
    expect(enqueueErrRes.status).toBe(503)
    expect(em.list).toHaveLength(1)
    expect(em.list[0].status).toBe('failed')
    expect(em.list[0].errorCode).toBe('enqueue_failed')
  })
})
