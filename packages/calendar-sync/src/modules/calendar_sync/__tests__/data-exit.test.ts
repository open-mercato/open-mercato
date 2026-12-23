import fs from 'node:fs'
import path from 'node:path'
import { validateDataExitDeclaration } from '@open-mercato/shared/modules/data-exit'
import dataExit from '../data-exit'

describe('calendar_sync data-exit GDPR return declaration', () => {
  const snapshotPath = path.join(__dirname, '..', 'migrations', '.snapshot-open-mercato.json')
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as {
    tables: Array<{ name: string; columns: Record<string, unknown> }>
  }

  const tableToEntityId: Record<string, string> = {
    calendar_sync_channel_setups: 'calendar_sync:calendar_channel_setup',
    calendar_sync_connections: 'calendar_sync:calendar_connection',
    calendar_sync_event_links: 'calendar_sync:calendar_event_link',
    calendar_sync_external_events: 'calendar_sync:calendar_external_event',
    calendar_sync_interaction_statuses: 'calendar_sync:calendar_interaction_status',
    calendar_sync_series_identities: 'calendar_sync:calendar_series_identity',
    calendar_sync_settings: 'calendar_sync:calendar_sync_settings',
  }

  it('validates against the shared Data Exit contract', () => {
    expect(() => validateDataExitDeclaration('calendar_sync', dataExit)).not.toThrow()
  })

  it('covers 100% of calendar_sync snapshot tables and denies secrets, hashes, and opaque provider state', () => {
    const declaredEntities = dataExit.gdprReturn?.entities ?? {}
    const excludedEntities = dataExit.exclude ?? {}
    const covered = new Set([...Object.keys(declaredEntities), ...Object.keys(excludedEntities)])

    for (const table of snapshot.tables) {
      const entityId = tableToEntityId[table.name]
      expect(entityId).toBeDefined()
      expect(covered.has(entityId)).toBe(true)

      const policy = declaredEntities[entityId]
      if (!policy) continue
      const columns = new Set(Object.keys(table.columns))
      for (const field of policy.allowFields ?? []) {
        expect(columns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toMatch(/(token|secret|hash|provider_state|provider_page_state|expansion_page_state)/)
      }
      for (const nestedCol of Object.keys(policy.allowNestedPaths ?? {})) {
        expect(columns.has(nestedCol)).toBe(true)
      }
    }
  })
})
