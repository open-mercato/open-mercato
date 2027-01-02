import { expect, test } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { inspectTenantEncryptionSecret } from '@open-mercato/shared/lib/encryption/keyPolicy'

export const integrationMeta = {
  dependsOnModules: ['staff', 'auth', 'directory', 'entities', 'dictionaries', 'planner', 'resources'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const cliBin = path.join(repoRoot, 'packages', 'cli', 'dist', 'bin.js')
const appDir = path.join(repoRoot, 'apps', 'mercato')

const seedCli = path.join(repoRoot, 'packages', 'perf-seed', 'src', 'cli.ts')

function nodeArgs(args: string[]): string[] {
  const [suite, command, ...rest] = args
  return command === 'seed-perf' ? [seedCli, suite, ...rest] : [cliBin, ...args]
}

const ENCRYPTION_ENV = {
  TENANT_DATA_ENCRYPTION: 'yes',
  ALLOW_DERIVED_KMS_FALLBACK: 'true',
}

const { NODE_V8_COVERAGE: _ignoredCoverage, ...baseCliEnv } = process.env
const cliEnv: NodeJS.ProcessEnv = {
  ...baseCliEnv,
  ...ENCRYPTION_ENV,
  FORCE_COLOR: '0',
  NODE_NO_WARNINGS: '1',
}
const effectiveCliEnv = { ...cliEnv }
loadEnv({ path: path.join(appDir, '.env'), processEnv: effectiveCliEnv, quiet: true })
if (inspectTenantEncryptionSecret(effectiveCliEnv) !== 'ok') {
  cliEnv.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = randomBytes(32).toString('hex')
}

function runMercato(args: string[]): string {
  return execFileSync(process.execPath, nodeArgs(args), {
    cwd: appDir,
    encoding: 'utf8',
    timeout: 90_000,
    env: cliEnv,
  })
}

function activateEncryptionMaps(tenantId: string, organizationId: string): void {
  const output = runMercato(['entities', 'seed-encryption', '--tenant', tenantId, '--org', organizationId])
  expect(
    output,
    'TENANT_DATA_ENCRYPTION must be active for this test',
  ).not.toContain('TENANT_DATA_ENCRYPTION is disabled')
  expect(output).toContain('Encryption maps seeded')
  expect(output).toContain('staff:staff_leave_request')
  expect(output).toContain('staff:staff_support_ticket')
}

test('TC-STAFF-SEED-PERF-001: staff seed-perf validates tenant scope, encrypts text + jsonb at rest, and resumes idempotently', async ({ request }) => {
  test.slow()
  const token = await getAuthToken(request, 'admin')
  const { tenantId, userId } = getTokenScope(token)
  expect(tenantId).toBeTruthy()
  expect(userId).toBeTruthy()

  const suffix = randomUUID()
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tc-staff-seed-perf-'))
  const outputDir = path.join(directory, 'output')
  const ownersFile = path.join(directory, 'owners.json')
  const foreignTenantId = randomUUID()
  const foreignUserId = randomUUID()
  let organizationId: string | null = null

  try {
    organizationId = await createOrganizationFixture(request, token, {
      name: `Staff perf seed ${suffix}`,
      tenantId,
    })

    const baseArgs = [
      'staff', 'seed-perf',
      '--tier', 'XS',
      '--scale', '0.1',
      '--batch', '4',
      '--anchor', '2026-11-26',
      '--owners-file', ownersFile,
      '--out-dir', outputDir,
    ]

    const runRejected = (args: string[]) =>
      spawnSync(process.execPath, nodeArgs(args), {
        cwd: appDir,
        encoding: 'utf8',
        env: cliEnv,
        timeout: 30_000,
      })

    const readMembers = () =>
      withClient(async (client) =>
        (await client.query<{ id: string; display_name: string; user_id: string | null }>(
          'select id, display_name, user_id from staff_team_members where tenant_id = $1 and organization_id = $2 order by id',
          [tenantId, organizationId],
        )).rows,
      )

    const readLeaveRequests = () =>
      withClient(async (client) =>
        (await client.query<{
          id: string
          note: string | null
          decision_comment: string | null
          unavailability_reason_value: string | null
        }>(
          'select id, note, decision_comment, unavailability_reason_value from staff_leave_requests where tenant_id = $1 and organization_id = $2 order by id',
          [tenantId, organizationId],
        )).rows,
      )

    const readSupportTickets = () =>
      withClient(async (client) =>
        (await client.query<{ id: string; customer_request_snapshot: unknown }>(
          'select id, customer_request_snapshot from staff_support_tickets where tenant_id = $1 and organization_id = $2 order by id',
          [tenantId, organizationId],
        )).rows,
      )

    // Create a foreign tenant + user to verify cross-tenant refusal
    await withClient(async (client) => {
      await client.query(
        'insert into tenants (id, name, created_at, updated_at) values ($1, $2, now(), now())',
        [foreignTenantId, `Staff perf control ${suffix}`],
      )
      await client.query(
        'insert into users (id, tenant_id, email, created_at) values ($1, $2, $3, now())',
        [foreignUserId, foreignTenantId, `staff-perf-${suffix}@example.test`],
      )
    })

    // 1. Cross-tenant owner refusal
    await writeFile(ownersFile, JSON.stringify({ owners: [{ userId: foreignUserId }] }))
    const rejectedOwner = runRejected([...baseArgs, '--tenant', tenantId, '--org', organizationId])
    expect(rejectedOwner.status).toBe(2)
    expect(rejectedOwner.stderr).toContain('Every owner must be an existing user of the selected tenant')

    // 2. Cross-tenant org/tenant mismatch refusal
    const rejectedScope = runRejected([...baseArgs, '--tenant', foreignTenantId, '--org', organizationId])
    expect(rejectedScope.status).not.toBe(0)
    expect(rejectedScope.stderr).toMatch(/organization must.*belong|Database CLI tenant binding is unavailable/i)
    expect(await readMembers()).toEqual([])

    // 3. Valid encrypted fresh run
    await writeFile(ownersFile, JSON.stringify({ owners: [{ userId }] }))
    activateEncryptionMaps(tenantId, organizationId)

    const validArgs = [...baseArgs, '--tenant', tenantId, '--org', organizationId]
    const firstOutput = runMercato(validArgs)
    expect(firstOutput).toContain('verification passed')

    const seededMembers = await readMembers()
    expect(seededMembers).toHaveLength(10)
    expect(seededMembers.some((row) => row.user_id === userId)).toBe(true)

    // Verify ciphertext at rest for text columns (staff_leave_requests) AND jsonb column (staff_support_tickets)
    const seededLeaves = await readLeaveRequests()
    expect(seededLeaves.length).toBeGreaterThan(0)
    expect(
      seededLeaves.every(
        (row) =>
          typeof row.note === 'string'
          && isEncryptedPayloadShape(row.note)
          && (row.decision_comment === null || isEncryptedPayloadShape(row.decision_comment))
          && typeof row.unavailability_reason_value === 'string'
          && isEncryptedPayloadShape(row.unavailability_reason_value),
      ),
    ).toBe(true)
    expect(
      seededLeaves.some(
        (row) => typeof row.decision_comment === 'string' && isEncryptedPayloadShape(row.decision_comment),
      ),
    ).toBe(true)

    const seededTickets = await readSupportTickets()
    expect(seededTickets.length).toBeGreaterThan(0)
    expect(
      seededTickets.every(
        (row) =>
          typeof row.customer_request_snapshot === 'string'
          && isEncryptedPayloadShape(row.customer_request_snapshot),
      ),
    ).toBe(true)

    const manifest = JSON.parse(await readFile(path.join(outputDir, 'manifest.json'), 'utf8')) as Record<string, unknown>
    expect(manifest).toMatchObject({
      suite: 'staff',
      profile: 'perf-v1',
      tenantId,
      organizationId,
      counts: {
        staff_team_members: 10,
      },
    })
    const catalog = JSON.parse(await readFile(path.join(outputDir, 'catalog.json'), 'utf8')) as {
      suite: string
      searchTerms: { unique: unknown[]; prefix: unknown[]; common: unknown[]; noMatch: unknown[] }
    }
    expect(catalog.suite).toBe('staff')
    expect(catalog.searchTerms.unique.length).toBeGreaterThan(0)
    expect(catalog.searchTerms.noMatch.length).toBeGreaterThan(0)

    // 4. Simulate a crash after DB commit before checkpoint update & verify --resume replays idempotently
    const statePath = path.join(outputDir, 'seed-state.json')
    const savedState = JSON.parse(await readFile(statePath, 'utf8')) as {
      progress: Record<string, number>
      counts: Record<string, number>
      insertFinishedAt: string | null
    }
    const setupCountKeys = new Set([
      'staff_teams',
      'staff_team_roles',
      'staff_time_tags',
      'staff_time_projects',
      'staff_time_task_statuses',
      'staff_support_routing_rules',
    ])
    savedState.progress = {
      nextMemberIndex: 0,
      nextTaskIndex: 0,
      nextEntryIndex: 0,
      nextReportIndex: 0,
    }
    for (const key of Object.keys(savedState.counts)) {
      if (!setupCountKeys.has(key)) savedState.counts[key] = 0
    }
    savedState.insertFinishedAt = null
    await writeFile(statePath, JSON.stringify(savedState, null, 2))

    const resumeOutput = runMercato([...validArgs, '--resume'])
    expect(resumeOutput).toContain('resuming at member 0/10')
    expect(resumeOutput).toContain('verification passed')
    expect(await readMembers()).toEqual(seededMembers)
    expect(await readSupportTickets()).toHaveLength(seededTickets.length)

    // 5. Re-running --resume on an already-finished checkpoint is a clean no-op
    const completedResumeOutput = runMercato([...validArgs, '--resume'])
    expect(completedResumeOutput).toContain('resuming at member 10/10')
    expect(completedResumeOutput).toContain('verification passed')
    expect(await readMembers()).toEqual(seededMembers)
  } finally {
    try {
      if (organizationId) {
        await deleteOrganizationIfExists(request, token, organizationId)
      }
      await withClient(async (client) => {
        await client.query('delete from users where id = $1 and tenant_id = $2', [foreignUserId, foreignTenantId])
        await client.query('delete from tenants where id = $1', [foreignTenantId])
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
})
