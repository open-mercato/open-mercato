/** @jest-environment node */
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AgentWorkspaceManager } from '../lib/runtime/agentWorkspaceManager'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const SESSION_TOKEN = 'omsess_secret-bearer-token-value'

describe('AgentWorkspaceManager sandbox naming (#10624)', () => {
  let workspaceRoot: string

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(path.join(tmpdir(), 'om-agent-workspace-'))
  })

  afterEach(async () => {
    await rm(workspaceRoot, { recursive: true, force: true })
  })

  function makeManager() {
    return new AgentWorkspaceManager({ workspaceRoot, containerRoot: '/container/work', poolSize: 4 })
  }

  it('never puts the session token on a disk path, even when a caller still passes it', async () => {
    const lease = await makeManager().acquire(SESSION_TOKEN)
    try {
      for (const dir of [lease.root, lease.inDir, lease.outDir, lease.containerInDir, lease.containerOutDir]) {
        expect(dir).not.toContain(SESSION_TOKEN)
        expect(dir).not.toContain('secret-bearer-token-value')
      }
      expect((await stat(lease.inDir)).isDirectory()).toBe(true)
      expect((await stat(lease.outDir)).isDirectory()).toBe(true)
    } finally {
      await lease.release()
    }
  })

  it('groups each run under its tenant with a fresh random run id', async () => {
    const manager = makeManager()
    const first = await manager.acquire({ tenantId: TENANT_A })
    const second = await manager.acquire({ tenantId: TENANT_A })
    const other = await manager.acquire({ tenantId: TENANT_B })
    try {
      expect(path.dirname(first.root)).toBe(path.join(workspaceRoot, `t-${TENANT_A}`))
      expect(path.dirname(other.root)).toBe(path.join(workspaceRoot, `t-${TENANT_B}`))
      expect(first.root).not.toBe(second.root)
      expect(path.basename(first.root)).toMatch(/^[0-9a-f]{32}$/)
      expect(first.containerInDir).toBe(`/container/work/t-${TENANT_A}/${path.basename(first.root)}/in`)
      expect(first.containerOutDir).toBe(`/container/work/t-${TENANT_A}/${path.basename(first.root)}/out`)
    } finally {
      await Promise.all([first.release(), second.release(), other.release()])
    }
  })

  it('keeps a tenant id from escaping the workspace root', async () => {
    const lease = await makeManager().acquire({ tenantId: '../../etc' })
    try {
      expect(lease.root.startsWith(workspaceRoot + path.sep)).toBe(true)
      expect(path.basename(path.dirname(lease.root))).toBe('t-etc')
    } finally {
      await lease.release()
    }
  })

  it('falls back to _shared for empty, null, or punctuation-only tenant ids', async () => {
    const manager = makeManager()
    const leases = await Promise.all([
      manager.acquire({}),
      manager.acquire({ tenantId: null }),
      manager.acquire({ tenantId: '' }),
      manager.acquire({ tenantId: '../..' }),
    ])
    try {
      for (const lease of leases) {
        expect(lease.root.startsWith(workspaceRoot + path.sep)).toBe(true)
        expect(path.basename(path.dirname(lease.root))).toBe('_shared')
        expect(path.basename(lease.root)).toMatch(/^[0-9a-f]{32}$/)
      }
    } finally {
      await Promise.all(leases.map((lease) => lease.release()))
    }
  })

  it('wipes the run directory on release and tolerates repeated release calls', async () => {
    const lease = await makeManager().acquire({ tenantId: TENANT_A })
    await lease.release()
    await expect(lease.release()).resolves.toBeUndefined()
    expect(await readdir(path.join(workspaceRoot, `t-${TENANT_A}`))).toEqual([])
  })
})

describe('AgentWorkspaceManager lease exclusivity (#10624)', () => {
  let workspaceRoot: string
  const originalPoolSize = process.env.OM_OPENCODE_POOL_SIZE

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(path.join(tmpdir(), 'om-agent-workspace-'))
  })

  afterEach(async () => {
    if (originalPoolSize === undefined) delete process.env.OM_OPENCODE_POOL_SIZE
    else process.env.OM_OPENCODE_POOL_SIZE = originalPoolSize
    await rm(workspaceRoot, { recursive: true, force: true })
  })

  it('never lets a second tenant run directory exist beside a live one, even with OM_OPENCODE_POOL_SIZE above 1', async () => {
    process.env.OM_OPENCODE_POOL_SIZE = '4'
    const manager = new AgentWorkspaceManager({ workspaceRoot, containerRoot: '/container/work' })
    const first = await manager.acquire({ tenantId: TENANT_A })
    let second: Awaited<ReturnType<AgentWorkspaceManager['acquire']>> | null = null
    const pending = manager.acquire({ tenantId: TENANT_B }).then((lease) => {
      second = lease
      return lease
    })
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(second).toBeNull()
      expect(await readdir(workspaceRoot)).toEqual([`t-${TENANT_A}`])
      await first.release()
      const lease = await pending
      expect(await readdir(path.join(workspaceRoot, `t-${TENANT_A}`))).toEqual([])
      expect(lease.root.startsWith(path.join(workspaceRoot, `t-${TENANT_B}`))).toBe(true)
    } finally {
      await first.release()
      await (await pending).release()
    }
  })
})
