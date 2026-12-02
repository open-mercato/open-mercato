import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  EnforcementAudience,
  MfaChallenge,
  MfaChallengeStep,
  MfaEnforcementPolicy,
  MfaRecoveryCode,
  PrincipalType,
  UserMfaMethod,
} from '../data/entities'
import { Migration20261202120000_portal_mfa_principal } from '../migrations/Migration20261202120000_portal_mfa_principal'

type SnapshotColumn = { default: string | null; enumItems: string[]; nullable: boolean }
type SnapshotTable = {
  name: string
  columns: Record<string, SnapshotColumn>
  indexes: Array<{ keyName: string }>
  checks: Array<{ name: string }>
}

const snapshot = JSON.parse(
  readFileSync(path.join(__dirname, '..', 'migrations', '.snapshot-open-mercato.json'), 'utf8'),
) as { tables: SnapshotTable[] }

function collectStatements(run: (migration: Migration20261202120000_portal_mfa_principal) => void | Promise<void>): string[] {
  const statements: string[] = []
  const migration = new Migration20261202120000_portal_mfa_principal({} as never, {} as never)
  jest.spyOn(migration, 'addSql').mockImplementation((sql) => { statements.push(String(sql)) })
  void run(migration)
  return statements
}

function findTable(name: string): SnapshotTable {
  const table = snapshot.tables.find((entry) => entry.name === name)
  if (!table) throw new Error(`[internal] missing snapshot table ${name}`)
  return table
}

describe('portal MFA principal and audience schema', () => {
  test('entity defaults keep existing rows on the backoffice principal and audience', () => {
    expect(new UserMfaMethod().principalType).toBe(PrincipalType.USER)
    expect(new MfaRecoveryCode().principalType).toBe(PrincipalType.USER)
    const challenge = new MfaChallenge()
    expect(challenge.principalType).toBe(PrincipalType.USER)
    expect(challenge.step).toBe(MfaChallengeStep.CHALLENGE)
    expect(challenge.flow).toBeUndefined()
    expect(challenge.organizationId).toBeUndefined()
    expect(new MfaEnforcementPolicy().audience).toBe(EnforcementAudience.BACKOFFICE)
  })

  test('up adds constrained discriminator columns and replaces the lookup indexes', () => {
    const sql = collectStatements((migration) => migration.up()).join('\n')
    for (const table of ['user_mfa_methods', 'mfa_recovery_codes', 'mfa_challenges']) {
      expect(sql).toContain(`alter table "${table}" add column "principal_type" text check ("principal_type" in ('user', 'customer_user')) not null default 'user'`)
    }
    expect(sql).toContain(`add column "organization_id" uuid null`)
    expect(sql).toContain(`add column "flow" text check ("flow" in ('password', 'magic_link', 'invitation')) null`)
    expect(sql).toContain(`add column "step" text check ("step" in ('challenge', 'enroll')) not null default 'challenge'`)
    expect(sql).toContain(`add column "audience" text check ("audience" in ('backoffice', 'portal')) not null default 'backoffice'`)
    expect(sql).toContain('drop index if exists "idx_user_mfa_methods_user_type"')
    expect(sql).toContain('create index "idx_user_mfa_methods_principal_type" on "user_mfa_methods" ("principal_type", "user_id", "type", "is_active")')
    expect(sql).toContain('drop index if exists "idx_mfa_recovery_codes_user"')
    expect(sql).toContain('create index "idx_mfa_recovery_codes_principal" on "mfa_recovery_codes" ("principal_type", "user_id", "is_used")')
    expect(sql).toContain('drop index if exists "idx_mfa_enforcement_scope"')
    expect(sql).toContain('create index "idx_mfa_enforcement_audience_scope" on "mfa_enforcement_policies" ("audience", "scope", "tenant_id")')
  })

  test('down purges portal rows before dropping columns and restores the original indexes', () => {
    const statements = collectStatements((migration) => migration.down())
    const firstDrop = statements.findIndex((statement) => statement.includes('drop column'))
    const purgeIndexes = [
      statements.findIndex((statement) => statement === `delete from "user_mfa_methods" where "principal_type" = 'customer_user';`),
      statements.findIndex((statement) => statement === `delete from "mfa_recovery_codes" where "principal_type" = 'customer_user';`),
      statements.findIndex((statement) => statement === `delete from "mfa_challenges" where "principal_type" = 'customer_user';`),
      statements.findIndex((statement) => statement === `delete from "mfa_enforcement_policies" where "audience" = 'portal';`),
    ]
    for (const position of purgeIndexes) {
      expect(position).toBeGreaterThanOrEqual(0)
      expect(position).toBeLessThan(firstDrop)
    }
    const sql = statements.join('\n')
    expect(sql).toContain('create index "idx_user_mfa_methods_user_type" on "user_mfa_methods" ("user_id", "type", "is_active")')
    expect(sql).toContain('create index "idx_mfa_recovery_codes_user" on "mfa_recovery_codes" ("user_id", "is_used")')
    expect(sql).toContain('create index "idx_mfa_enforcement_scope" on "mfa_enforcement_policies" ("scope", "tenant_id")')
  })

  test('snapshot records the new columns, checks and indexes', () => {
    for (const name of ['user_mfa_methods', 'mfa_recovery_codes', 'mfa_challenges']) {
      const table = findTable(name)
      const column = table.columns.principal_type
      expect(column).toMatchObject({ default: "'user'", nullable: false, enumItems: ['user', 'customer_user'] })
      expect(table.checks.map((check) => check.name)).toContain(`${name}_principal_type_check`)
    }
    const challenges = findTable('mfa_challenges')
    expect(Object.keys(challenges.columns)).toEqual(expect.arrayContaining(['organization_id', 'flow', 'step']))
    const policies = findTable('mfa_enforcement_policies')
    expect(Object.keys(policies.columns)).toContain('audience')
    expect(policies.indexes.map((index) => index.keyName)).toContain('idx_mfa_enforcement_audience_scope')
    expect(policies.indexes.map((index) => index.keyName)).not.toContain('idx_mfa_enforcement_scope')
    expect(findTable('user_mfa_methods').indexes.map((index) => index.keyName)).not.toContain('idx_user_mfa_methods_user_type')
    expect(findTable('mfa_recovery_codes').indexes.map((index) => index.keyName)).not.toContain('idx_mfa_recovery_codes_user')
  })
})
