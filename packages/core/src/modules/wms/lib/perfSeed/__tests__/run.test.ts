import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { PerfSeedDatabase } from '@open-mercato/shared/lib/perfSeed'
import { runWmsPerfSeed, SEED_PERF_EXIT } from '../run'
import { WMS_SEED_TABLES } from '../types'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333331'

function createContainerWithMockDb(responses: Array<{ rows: unknown[] }>): AppContainer {
  let idx = 0
  const db = new Kysely<PerfSeedDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () =>
        new (class extends DummyDriver {
          override async acquireConnection() {
            return {
              executeQuery: async <R>() => {
                const res = responses[idx] ?? { rows: [] }
                idx += 1
                return res as { rows: R[] }
              },
              streamQuery: async function* () {
                return
              },
            }
          }
        })(),
      createIntrospector: (inner) => new PostgresIntrospector(inner),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })

  const em = {
    fork: () => em,
    getKysely: () => db,
  }
  return {
    resolve: (key: string) => (key === 'em' ? em : null),
    hasRegistration: () => false,
    dispose: async () => undefined,
  } as unknown as AppContainer
}

describe('wms perfSeed run orchestrator', () => {
  it('exits with code 2 on usage errors and prints usage', async () => {
    const lines: string[] = []
    const errors: string[] = []
    const code = await runWmsPerfSeed(['--tier', 'XS'], {
      createContainer: jest.fn(),
      writeLine: (line) => lines.push(line),
      writeError: (line) => errors.push(line),
    })
    expect(code).toBe(SEED_PERF_EXIT.usage)
    expect(errors.join('\n')).toContain('Usage: mercato wms seed-perf')
  })

  it('exits with code 2 when catalog flags are passed without --link-existing', async () => {
    const errors: string[] = []
    const code = await runWmsPerfSeed(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--catalog-catalog', 'cat.json', '--dry-run'],
      {
        createContainer: jest.fn(),
        writeLine: () => undefined,
        writeError: (line) => errors.push(line),
      },
    )
    expect(code).toBe(SEED_PERF_EXIT.usage)
    expect(errors.join('\n')).toContain('--link-existing')
  })

  it('outputs deterministic counts for all 12 tables on --dry-run without touching DB', async () => {
    const lines: string[] = []
    const errors: string[] = []
    const createContainer = jest.fn()

    const code = await runWmsPerfSeed(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--anchor', '2026-12-23', '--dry-run'],
      {
        createContainer,
        writeLine: (line) => lines.push(line),
        writeError: (line) => errors.push(line),
      },
    )

    expect(code).toBe(SEED_PERF_EXIT.ok)
    expect(errors).toEqual([])
    expect(createContainer).not.toHaveBeenCalled()
    const joined = lines.join('\n')
    for (const table of WMS_SEED_TABLES) {
      expect(joined).toContain(`${table}:`)
    }
    expect(joined).toContain('wms_inventory_movements: 2400')
    expect(joined).toContain('wms_inventory_balances: 600')
  })

  it('outputs expected minimum putaway task count for XS --scale 0.05 --dry-run', async () => {
    const lines: string[] = []
    const errors: string[] = []
    const createContainer = jest.fn()

    const code = await runWmsPerfSeed(
      [
        '--tenant', TENANT_ID,
        '--org', ORG_ID,
        '--tier', 'XS',
        '--scale', '0.05',
        '--seed', '20261224',
        '--anchor', '2026-12-24',
        '--dry-run',
      ],
      {
        createContainer,
        writeLine: (line) => lines.push(line),
        writeError: (line) => errors.push(line),
      },
    )

    expect(code).toBe(SEED_PERF_EXIT.ok)
    expect(errors).toEqual([])
    expect(createContainer).not.toHaveBeenCalled()
    const joined = lines.join('\n')
    expect(joined).toContain('wms_asns: 4')
    expect(joined).toContain('wms_putaway_tasks: 8')
    expect(joined).toContain('wms_inventory_lots: 30')
  })

  it('returns exit code 4 on advisory lock contention', async () => {
    const errors: string[] = []
    const container = createContainerWithMockDb([
      { rows: [{ id: ORG_ID }] }, // validateOrganizationScope
      { rows: [{ id: USER_ID }] }, // resolveValidatedOwners (org-scoped human user)
      { rows: [{ timeout: '0' }] }, // current_setting('idle_session_timeout')
      { rows: [{ locked: false }] }, // pg_try_advisory_lock -> contended!
    ])

    const code = await runWmsPerfSeed(
      [
        '--tenant', TENANT_ID,
        '--org', ORG_ID,
        '--tier', 'XS',
        '--scale', '0.05',
        '--anchor', '2026-12-23',
        '--out-dir', '/tmp/wms-perf-lock-test-nonexistent',
      ],
      {
        createContainer: async () => container,
        writeLine: () => undefined,
        writeError: (line) => errors.push(line),
      },
    )

    expect(code).toBe(SEED_PERF_EXIT.resumable)
    expect(errors.join('\n')).toContain('Another seed run is using this scope or output directory')
  })

  it('returns exit code 2 when organization is invalid or does not belong to tenant', async () => {
    const errors: string[] = []
    const container = createContainerWithMockDb([{ rows: [] }])

    const code = await runWmsPerfSeed(
      [
        '--tenant', TENANT_ID,
        '--org', ORG_ID,
        '--tier', 'XS',
        '--out-dir', '/tmp/wms-perf-bad-org-nonexistent',
      ],
      {
        createContainer: async () => container,
        writeLine: () => undefined,
        writeError: (line) => errors.push(line),
      },
    )

    expect(code).toBe(SEED_PERF_EXIT.usage)
    expect(errors.join('\n')).toContain('organization must be active')
  })
})
