import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

const warn = jest.fn()

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = { warn: (...args: unknown[]) => warn(...args), info: jest.fn(), error: jest.fn(), debug: jest.fn() }
  const withChild = { ...logger, child: () => withChild }
  return { createLogger: () => withChild }
})

import { collectArtifacts } from '../lib/runtime/artifactCollector'
import { readRunArtifactCaptureFailure, summarizeArtifactCaptureFailures } from '../lib/trace/artifactCaptureStatus'
import { AgentRun } from '../data/entities'
import { isRuntimeAuditWriteActive } from '../lib/identity/agentWriteScope'
import { createTestArtifactEncryption, passThroughArtifactEncryption } from './support/artifactEncryption'

const RUN_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const SECRET_NAMES = ['salary-report-jane.csv', 'board-minutes.pdf']

type RunRow = Record<string, unknown>

function makeEm(found: boolean = true) {
  const run: RunRow = {
    id: RUN_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    artifactCaptureFailedCount: 0,
    artifactCaptureFailureReason: null,
  }
  const flushedUnderRuntimeAudit: boolean[] = []
  const em = {
    fork: () => em,
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      expect(entity).toBe(AgentRun)
      expect(where).toEqual({ id: RUN_ID, tenantId: TENANT_ID, organizationId: ORG_ID })
      return found ? run : null
    }),
    flush: jest.fn(async () => {
      flushedUnderRuntimeAudit.push(isRuntimeAuditWriteActive())
    }),
  }
  return { em, run, flushedUnderRuntimeAudit }
}

function makeStorage() {
  let seq = 0
  return {
    _resolveService: async () => ({
      upload: async () => ({ key: `k-${++seq}` }),
      download: async () => ({ buffer: Buffer.alloc(0) }),
    }),
  }
}

function makeContainer(registrations: Record<string, unknown>) {
  return {
    hasRegistration: (name: string) => name in registrations,
    resolve<T = unknown>(name: string): T {
      if (!(name in registrations)) throw new Error(`[internal] unregistered ${name}`)
      return registrations[name] as T
    },
  }
}

function makeCommandBus() {
  const execute = jest.fn(async (_id: string, { input }: { input: { artifacts: unknown[] } }) => ({
    result: { artifactIds: input.artifacts.map((_row, index) => `a-${index}`) },
  }))
  return { bus: { execute } as unknown as CommandBus, execute }
}

async function run(registrations: Record<string, unknown>) {
  const { bus, execute } = makeCommandBus()
  const result = await collectArtifacts({
    commandBus: bus,
    commandCtx: { container: makeContainer(registrations) } as unknown as CommandRuntimeContext,
    outDir,
    runId: RUN_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
  })
  return { result, execute }
}

let outDir: string

beforeEach(async () => {
  warn.mockReset()
  outDir = await mkdtemp(path.join(os.tmpdir(), 'om-artifact-collector-'))
  for (const name of SECRET_NAMES) await writeFile(path.join(outDir, name), 'confidential', 'utf8')
})

afterEach(async () => {
  await rm(outDir, { recursive: true, force: true })
})

describe('collectArtifacts — not-stored files', () => {
  it('reports encryption_unavailable, records count + reason on the run row, and logs no file names', async () => {
    const { em, run: runRow, flushedUnderRuntimeAudit } = makeEm()

    const { result, execute } = await run({
      em,
      storageService: makeStorage(),
      tenantEncryptionService: passThroughArtifactEncryption,
    })

    expect(result.capturedCount).toBe(0)
    expect(result.failure).toEqual({ count: 2, reason: 'encryption_unavailable' })
    expect(execute).not.toHaveBeenCalled()
    expect(runRow).toMatchObject({
      artifactCaptureFailedCount: 2,
      artifactCaptureFailureReason: 'encryption_unavailable',
    })
    expect(flushedUnderRuntimeAudit).toEqual([true])
    expect(readRunArtifactCaptureFailure(runRow)).toEqual({ count: 2, reason: 'encryption_unavailable' })
    expect(JSON.stringify(runRow)).not.toMatch(/salary|board-minutes/)

    expect(warn).toHaveBeenCalledWith('agent artifact capture did not store files', {
      runId: RUN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      count: 2,
      reason: 'encryption_unavailable',
    })
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/salary|board-minutes|confidential/)
  })

  it('reports storage_unavailable when storage is not configured', async () => {
    const { em, run: runRow } = makeEm()
    const encryption = createTestArtifactEncryption()

    const { result } = await run({ em, tenantEncryptionService: encryption.service })

    expect(result.failure).toEqual({ count: 2, reason: 'storage_unavailable' })
    expect(readRunArtifactCaptureFailure(runRow)).toEqual({ count: 2, reason: 'storage_unavailable' })
  })

  it('records nothing when every file is stored', async () => {
    const { em, run: runRow } = makeEm()
    const encryption = createTestArtifactEncryption()

    const { result, execute } = await run({
      em,
      storageService: makeStorage(),
      tenantEncryptionService: encryption.service,
    })

    expect(result.failure).toBeNull()
    expect(result.capturedCount).toBe(2)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(em.flush).not.toHaveBeenCalled()
    expect(readRunArtifactCaptureFailure(runRow)).toBeNull()
  })

  it('skips the record when the run is not in the caller scope', async () => {
    const { em } = makeEm(false)

    const { result } = await run({
      em,
      storageService: makeStorage(),
      tenantEncryptionService: passThroughArtifactEncryption,
    })

    expect(result.failure).toEqual({ count: 2, reason: 'encryption_unavailable' })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('never throws when recording the failure fails', async () => {
    const { em } = makeEm()
    em.flush.mockRejectedValueOnce(new Error('[internal] db down'))

    const { result } = await run({
      em,
      storageService: makeStorage(),
      tenantEncryptionService: passThroughArtifactEncryption,
    })

    expect(result.failure).toEqual({ count: 2, reason: 'encryption_unavailable' })
  })
})

describe('artifactCaptureStatus helpers', () => {
  it('prefers encryption_unavailable when reasons are mixed', () => {
    expect(summarizeArtifactCaptureFailures(['storage_unavailable', 'encryption_unavailable'])).toEqual({
      count: 2,
      reason: 'encryption_unavailable',
    })
    expect(summarizeArtifactCaptureFailures([])).toBeNull()
  })

  it('reads no failure from a zero count or an unknown reason', () => {
    expect(readRunArtifactCaptureFailure({ artifactCaptureFailedCount: 0, artifactCaptureFailureReason: null })).toBeNull()
    expect(
      readRunArtifactCaptureFailure({ artifactCaptureFailedCount: 3, artifactCaptureFailureReason: 'x' }),
    ).toBeNull()
    expect(readRunArtifactCaptureFailure(null)).toBeNull()
    expect(
      readRunArtifactCaptureFailure({ artifactCaptureFailedCount: 1, artifactCaptureFailureReason: 'storage_unavailable' }),
    ).toEqual({ count: 1, reason: 'storage_unavailable' })
  })
})
