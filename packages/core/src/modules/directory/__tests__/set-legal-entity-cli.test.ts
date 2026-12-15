import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseSetLegalEntityArgs, runSetLegalEntityCommand } from '../cli'
import type { LegalEntityIdentity, LegalEntityService } from '../lib/legalEntity'

describe('mercato directory set-legal-entity CLI', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'om-legal-entity-cli-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function createServiceMock(initial: LegalEntityIdentity | null = null) {
    let current = initial
    const service: jest.Mocked<LegalEntityService> = {
      resolve: jest.fn(async () => ({
        identity: current,
        source: current ? 'instance' : 'none',
        updatedAt: current ? '2026-12-12T00:00:00.000Z' : null,
      })),
      save: jest.fn(async ({ identity }) => {
        current = identity
        return {
          identity: current,
          source: 'instance',
          updatedAt: '2026-12-12T01:00:00.000Z',
        }
      }),
      invalidate: jest.fn(async () => undefined),
    }
    return service
  }

  it('writes on first run and reports unchanged without writing on identical second run', async () => {
    const file = join(dir, 'legal-entity.json')
    writeFileSync(
      file,
      JSON.stringify({ name: 'Example GmbH', email: 'privacy@example.com', address: 'Berlin' }),
      'utf8',
    )
    const service = createServiceMock(null)
    const em = { findOne: jest.fn() } as any
    const logs: string[] = []
    const args = parseSetLegalEntityArgs(['--file', file, '--scope', 'instance'])

    const first = await runSetLegalEntityCommand(args, {
      legalEntityService: service,
      em,
      log: (m) => logs.push(m),
    })
    expect(first.status).toBe('updated')
    expect(service.save).toHaveBeenCalledTimes(1)

    const second = await runSetLegalEntityCommand(args, {
      legalEntityService: service,
      em,
      log: (m) => logs.push(m),
    })
    expect(second.status).toBe('unchanged')
    expect(service.save).toHaveBeenCalledTimes(1)
    expect(logs.some((line) => line.includes('unchanged'))).toBe(true)
  })

  it('rejects invalid schema payloads without writing', async () => {
    const file = join(dir, 'bad.json')
    writeFileSync(file, JSON.stringify({ name: '' }), 'utf8')
    const service = createServiceMock(null)
    const em = { findOne: jest.fn() } as any
    const args = parseSetLegalEntityArgs(['--file', file, '--scope', 'instance'])

    await expect(
      runSetLegalEntityCommand(args, { legalEntityService: service, em, log: () => {} }),
    ).rejects.toThrow(/validation failed/i)
    expect(service.save).not.toHaveBeenCalled()
  })

  it('supports --dry-run without writing', async () => {
    const file = join(dir, 'dry.json')
    writeFileSync(file, JSON.stringify({ name: 'Dry Run Corp' }), 'utf8')
    const service = createServiceMock(null)
    const em = { findOne: jest.fn() } as any
    const args = parseSetLegalEntityArgs(['--file', file, '--scope', 'instance', '--dry-run'])

    const result = await runSetLegalEntityCommand(args, {
      legalEntityService: service,
      em,
      log: () => {},
    })
    expect(result.status).toBe('dry-run')
    expect(service.save).not.toHaveBeenCalled()
  })

  it('rejects an unresolvable --tenant-id when --scope tenant is passed', async () => {
    const file = join(dir, 'tenant.json')
    writeFileSync(file, JSON.stringify({ name: 'Tenant Co' }), 'utf8')
    const service = createServiceMock(null)
    const em = { findOne: jest.fn(async () => null) } as any
    const args = parseSetLegalEntityArgs([
      '--file',
      file,
      '--scope',
      'tenant',
      '--tenant-id',
      '11111111-1111-4111-8111-111111111111',
    ])

    await expect(
      runSetLegalEntityCommand(args, { legalEntityService: service, em, log: () => {} }),
    ).rejects.toThrow(/Tenant not found/i)
    expect(service.save).not.toHaveBeenCalled()
  })
})
