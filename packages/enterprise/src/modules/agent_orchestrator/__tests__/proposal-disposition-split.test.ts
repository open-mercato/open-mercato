import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const moduleRoot = join(__dirname, '..')
const read = (relativePath: string) => readFileSync(join(moduleRoot, relativePath), 'utf8')

describe('agent_proposals disposition attribution split', () => {
  const migration = read('migrations/Migration20261216120000_agent_orchestrator_entity_hygiene.ts')

  it('backfills the user column only from uuid values and the rule column only from rule markers', () => {
    expect(migration).toContain('add column "disposition_by_user_id" uuid null, add column "disposition_rule" varchar(64) null')
    expect(migration).toMatch(/"disposition_by_user_id" = case when "disposition_by" ~ \$\{UUID_PATTERN\} then "disposition_by"::uuid end/)
    expect(migration).toContain(`"disposition_rule" = case when "disposition_by" like 'rule:%' then left(nullif(substr("disposition_by", 6), ''), 64) end`)
    expect(migration).toContain('alter table "agent_proposals" drop column if exists "disposition_by";')
  })

  it('reads auto vs human approvals from the rule column in the KPI snapshot', () => {
    const snapshotService = read('lib/processes/kpis/snapshotService.ts')
    expect(snapshotService).toContain(`ap.disposition = 'approved' and ap.disposition_rule is not null`)
    expect(snapshotService).toContain(`ap.disposition = 'approved' and ap.disposition_rule is null`)
    expect(snapshotService).not.toMatch(/disposition_by\b/)
  })
})
