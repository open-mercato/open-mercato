import { createAgentOrchestratorKmsReadinessStub } from '../lib/kmsReadinessStub'
import type { KmsReadinessScanEvent, KmsReadinessSourceContext } from '@open-mercato/shared/lib/encryption/kmsReadiness'

function makeContext(hitTable?: string): KmsReadinessSourceContext {
  return {
    tenantId: null,
    batchSize: 500,
    derivedReader: null,
    classifyValue: async () => null,
    vaultReader: {
      preflight: async () => ({ ok: true }),
      readKey: async () => ({ status: 'absent' }),
      close: () => undefined,
    },
    query: async (sql) => {
      if (hitTable && sql.includes(`"${hitTable}"`)) return [{ '?column?': 1 }]
      return []
    },
  }
}

async function collect(iter: AsyncIterable<KmsReadinessScanEvent>): Promise<KmsReadinessScanEvent[]> {
  const out: KmsReadinessScanEvent[] = []
  for await (const event of iter) out.push(event)
  return out
}

describe('agent_orchestrator Phase-1 kmsReadinessSource stub', () => {
  it('declares all six artifact tables as owned', () => {
    const stub = createAgentOrchestratorKmsReadinessStub()
    expect(stub.id).toBe('agent_orchestrator')
    expect(stub.ownsTables).toEqual([
      'public.agent_runs',
      'public.agent_tool_calls',
      'public.agent_context_bundles',
      'public.agent_run_artifacts',
      'public.agent_spans',
      'public.agent_guardrail_checks',
    ])
  })

  it('emits nothing when no artifact references exist', async () => {
    const stub = createAgentOrchestratorKmsReadinessStub()
    expect(await collect(stub.scan(makeContext()))).toEqual([])
  })

  it('emits incomplete when any artifact reference exists', async () => {
    const stub = createAgentOrchestratorKmsReadinessStub()
    const events = await collect(stub.scan(makeContext('agent_spans')))
    expect(events.length).toBeGreaterThanOrEqual(1)
    expect(events.every((e) => e.kind === 'incomplete')).toBe(true)
    expect(events[0]).toMatchObject({
      kind: 'incomplete',
      reason: 'Phase 2 agent artifact inspection not yet implemented',
    })
  })
})
