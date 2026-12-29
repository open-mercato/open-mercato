import fs from 'node:fs'
import path from 'node:path'
import {
  DEMO_EXTERNAL_RUN_ID_PREFIX,
  buildDemoExternalRunId,
  cleanDemoSeedRows,
} from '../lib/demo/demoSeedCleanup'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'

describe('cli seed-demo --clean over encrypted agent_runs.input', () => {
  it('stamps demo runs with a deterministic plaintext external_run_id prefix', () => {
    expect(DEMO_EXTERNAL_RUN_ID_PREFIX).toBe('demo:')
    expect(buildDemoExternalRunId('run-123')).toBe('demo:run-123')
  })

  it('deletes dependent rows and demo agent_runs only for an exact match between the seed marker and each run ID', async () => {
    const executed: Array<{ sql: string; params: unknown[] }> = []
    const connection = {
      execute: jest.fn(async (sql: string, params: unknown[] = []) => {
        executed.push({ sql, params })
        return []
      }),
    }

    await cleanDemoSeedRows(connection, { tenantId: TENANT, organizationId: ORG })

    expect(executed).toHaveLength(6)
    const tablesInOrder = executed.map((entry) => {
      const match = entry.sql.match(/delete from (\w+)/i)
      return match?.[1]
    })
    expect(tablesInOrder).toEqual([
      'agent_corrections',
      'agent_tool_calls',
      'agent_spans',
      'agent_proposals',
      'process_instances',
      'agent_runs',
    ])

    for (const entry of executed) {
      expect(entry.sql).toContain('external_run_id = concat(?::text, id::text)')
      expect(entry.sql).toContain('tenant_id = ? and organization_id = ?')
      expect(entry.sql).not.toMatch(/input\s*->>|input\s*->/)
      expect(entry.params).toContain(TENANT)
      expect(entry.params).toContain(ORG)
      expect(entry.params).toContain(DEMO_EXTERNAL_RUN_ID_PREFIX)
    }
  })

  it('does not retain any encrypted-JSONB input demoSeed predicate in cli.ts', () => {
    const cliSource = fs.readFileSync(path.resolve(__dirname, '..', 'cli.ts'), 'utf8')
    expect(cliSource).not.toContain(`input->>'demoSeed'`)
    expect(cliSource).not.toContain(`input->'demo'->>'seed'`)
  })
})
