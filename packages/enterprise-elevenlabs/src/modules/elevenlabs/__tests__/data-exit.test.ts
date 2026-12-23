import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateDataExitDeclaration } from '@open-mercato/shared/modules/data-exit'
import { dataExit } from '../data-exit'
import { ELEVENLABS_ENTITY_IDS } from '../lib/constants'

type SnapshotTable = { name: string; columns: Record<string, unknown> }

const snapshot = JSON.parse(readFileSync(join(__dirname, '../migrations/.snapshot-open-mercato.json'), 'utf8')) as {
  tables: SnapshotTable[]
}

const TABLE_BY_ENTITY: Record<string, string> = {
  [ELEVENLABS_ENTITY_IDS.binding]: 'elevenlabs_agent_bindings',
  [ELEVENLABS_ENTITY_IDS.conversation]: 'elevenlabs_conversations',
  [ELEVENLABS_ENTITY_IDS.webhookReceipt]: 'elevenlabs_webhook_receipts',
  [ELEVENLABS_ENTITY_IDS.webhookRouteKey]: 'elevenlabs_webhook_route_keys',
}

function columnsOf(entityId: string): string[] {
  const table = snapshot.tables.find((candidate) => candidate.name === TABLE_BY_ENTITY[entityId])
  if (!table) throw new Error(`no snapshot table for ${entityId}`)
  return Object.keys(table.columns)
}

describe('elevenlabs data-exit declaration', () => {
  it('is a valid declaration', () => {
    expect(() => validateDataExitDeclaration('elevenlabs', dataExit)).not.toThrow()
  })

  it('excludes the webhook route key credentials and denies the binding route key', () => {
    expect(Object.keys(dataExit.exclude ?? {})).toEqual([ELEVENLABS_ENTITY_IDS.webhookRouteKey])
    expect(dataExit.denyFields?.[ELEVENLABS_ENTITY_IDS.binding]).toEqual(['route_key'])
  })

  it('projects only existing, non-secret columns in the GDPR return', () => {
    const entities = dataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(entities).sort()).toEqual(
      [ELEVENLABS_ENTITY_IDS.binding, ELEVENLABS_ENTITY_IDS.conversation, ELEVENLABS_ENTITY_IDS.webhookReceipt].sort(),
    )
    for (const [entityId, policy] of Object.entries(entities)) {
      const columns = columnsOf(entityId)
      for (const field of policy.allowFields) expect(columns).toContain(field)
      for (const omitted of ['tenant_id', 'route_key', 'config_snapshot', 'context', 'invitee_ref', 'last_error']) {
        expect(policy.allowFields).not.toContain(omitted)
      }
    }
  })
})
