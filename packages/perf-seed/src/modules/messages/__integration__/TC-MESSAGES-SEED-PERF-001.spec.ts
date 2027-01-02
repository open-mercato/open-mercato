import { expect, test } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { config as loadEnv } from 'dotenv'
import { fileURLToPath } from 'node:url'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { inspectTenantEncryptionSecret } from '@open-mercato/shared/lib/encryption/keyPolicy'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { createSeedNamespace, seedRecordId } from '../../../kit'
import { PERF_PROFILES } from '../lib/profile'
import { resolveThreadCount, rootMessageIdForThread } from '../lib/generator'
import { MESSAGE_SEED_SUITE } from '../lib/types'

export const integrationMeta = {
  dependsOnModules: ['messages', 'auth', 'directory', 'entities'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const cliBin = path.join(repoRoot, 'packages', 'cli', 'dist', 'bin.js')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const seedCli = path.join(repoRoot, 'packages', 'perf-seed', 'src', 'cli.ts')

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
  return execFileSync(process.execPath, [cliBin, ...args], {
    cwd: appDir,
    encoding: 'utf8',
    timeout: 60_000,
    env: cliEnv,
  })
}

function runSeed(args: string[]): string {
  return execFileSync(process.execPath, [seedCli, ...args], {
    cwd: appDir,
    encoding: 'utf8',
    timeout: 60_000,
    env: cliEnv,
  })
}

function activateEncryptionMaps(tenantId: string, organizationId: string): void {
  const output = runMercato([
    'entities',
    'seed-encryption',
    '--tenant',
    tenantId,
    '--org',
    organizationId,
  ])
  expect(
    output,
    'TENANT_DATA_ENCRYPTION must be active for this test to verify ciphertext at rest',
  ).not.toContain('TENANT_DATA_ENCRYPTION is disabled')
  expect(output).toContain('Encryption maps seeded')
  expect(output).toContain('messages:message')
  expect(output).toContain('messages:message_external_participant')
}

test('messages seed-perf enforces tenant scope, encrypts text and jsonb at rest, and replays idempotently on resume', async ({
  request,
}) => {
  test.slow()
  const token = await getAuthToken(request, 'admin')
  const { tenantId, userId } = getTokenScope(token)
  expect(tenantId).toBeTruthy()
  expect(userId).toBeTruthy()

  const suffix = randomUUID()
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tc-messages-seed-perf-'))
  const output = path.join(directory, 'output')
  const ownersFile = path.join(directory, 'owners.json')
  const foreignTenantId = randomUUID()
  const foreignUserId = randomUUID()
  let organizationId: string | null = null

  try {
    organizationId = await createOrganizationFixture(request, token, {
      name: `Messages perf seed ${suffix}`,
      tenantId,
    })

    const seedArgs = [
      'messages',
      '--tier',
      'XS',
      '--scale',
      '0.05',
      '--batch',
      '5',
      '--anchor',
      '2026-11-26',
      '--owners-file',
      ownersFile,
      '--out-dir',
      output,
    ]

    const readMessages = () =>
      withClient(async (client) =>
        (
          await client.query<{
            id: string
            subject: string
            body: string
            external_email: string | null
            action_data: unknown
            action_result: unknown
          }>(
            'select id, subject, body, external_email, action_data, action_result from messages where tenant_id = $1 and organization_id = $2 order by id',
            [tenantId, organizationId],
          )
        ).rows,
      )

    const readExternalParticipants = () =>
      withClient(async (client) =>
        (
          await client.query<{ id: string; email: string; name: string | null }>(
            'select id, email, name from message_external_participants where tenant_id = $1 and organization_id = $2 order by id',
            [tenantId, organizationId],
          )
        ).rows,
      )

    const runRejected = (args: string[]) =>
      spawnSync(process.execPath, [seedCli, ...args], {
        cwd: appDir,
        encoding: 'utf8',
        env: cliEnv,
        timeout: 15_000,
      })

    await withClient(async (client) => {
      await client.query(
        'insert into tenants (id, name, created_at, updated_at) values ($1, $2, now(), now())',
        [foreignTenantId, `Messages perf seed control ${suffix}`],
      )
      await client.query(
        'insert into users (id, tenant_id, email, created_at) values ($1, $2, $3, now())',
        [foreignUserId, foreignTenantId, `messages-perf-seed-${suffix}@example.test`],
      )
    })

    // Cross-tenant owner refusal
    await writeFile(ownersFile, JSON.stringify({ owners: [{ userId: foreignUserId }] }))
    const rejectedOwner = runRejected([...seedArgs, '--tenant', tenantId, '--org', organizationId])
    expect(rejectedOwner.status).toBe(2)
    expect(rejectedOwner.stderr).toContain(
      'Every owner must be an existing user of the selected tenant.',
    )

    // Cross-tenant organization refusal
    const rejectedScope = runRejected([
      ...seedArgs,
      '--tenant',
      foreignTenantId,
      '--org',
      organizationId,
    ])
    expect(rejectedScope.status).not.toBe(0)
    expect(rejectedScope.stderr).toMatch(
      /organization must.*belong|Database CLI tenant binding is unavailable/i,
    )
    expect(await readMessages()).toEqual([])

    // Valid encrypted seed run
    await writeFile(ownersFile, JSON.stringify({ owners: [{ userId }] }))
    activateEncryptionMaps(tenantId, organizationId)
    const validArgs = [...seedArgs, '--tenant', tenantId, '--org', organizationId]
    expect(runSeed(validArgs)).toContain('verification passed')

    const seededMessages = await readMessages()
    expect(seededMessages.length).toBeGreaterThanOrEqual(13)
    expect(
      seededMessages.every(
        (row) => isEncryptedPayloadShape(row.subject) && isEncryptedPayloadShape(row.body),
      ),
    ).toBe(true)

    const withActionData = seededMessages.filter((row) => row.action_data !== null)
    expect(withActionData.length).toBeGreaterThan(0)
    expect(withActionData.every((row) => isEncryptedPayloadShape(row.action_data))).toBe(true)

    const withActionResult = seededMessages.filter((row) => row.action_result !== null)
    expect(withActionResult.length).toBeGreaterThan(0)
    expect(withActionResult.every((row) => isEncryptedPayloadShape(row.action_result))).toBe(true)

    const withExternalEmail = seededMessages.filter((row) => row.external_email !== null)
    expect(withExternalEmail.length).toBeGreaterThan(0)
    expect(withExternalEmail.every((row) => isEncryptedPayloadShape(row.external_email))).toBe(true)

    const seededParticipants = await readExternalParticipants()
    expect(seededParticipants.length).toBeGreaterThan(0)
    expect(seededParticipants.every((row) => isEncryptedPayloadShape(row.email))).toBe(true)

    const manifest = JSON.parse(
      await readFile(path.join(output, 'manifest.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(manifest).toMatchObject({
      suite: 'messages',
      tenantId,
      organizationId,
      counts: { messages: seededMessages.length },
    })

    const catalog = JSON.parse(
      await readFile(path.join(output, 'catalog.json'), 'utf8'),
    ) as {
      suite: string
      searchTerms: { unique: unknown[]; common: unknown[]; prefix: unknown[]; noMatch: unknown[] }
    }
    expect(catalog.suite).toBe('messages')
    expect(catalog.searchTerms.unique.length).toBeGreaterThan(0)
    expect(catalog.searchTerms.noMatch.length).toBeGreaterThan(0)

    // Simulate interruption before final checkpoint by rewinding seed-state.json to index 0
    // and replaying every batch with --resume via PK onConflict idempotency.
    const statePath = path.join(output, 'seed-state.json')
    const state = JSON.parse(await readFile(statePath, 'utf8')) as {
      progress: { nextThreadIndex: number }
      counts: Record<string, number>
      insertFinishedAt: string | null
    }
    const zeroCounts = Object.fromEntries(Object.keys(state.counts).map((key) => [key, 0]))
    await writeFile(
      statePath,
      JSON.stringify(
        {
          ...state,
          progress: { nextThreadIndex: 0 },
          counts: zeroCounts,
          insertFinishedAt: null,
        },
        null,
        2,
      ),
    )

    expect(runSeed([...validArgs, '--resume'])).toContain('verification passed')
    expect(await readMessages()).toEqual(seededMessages)

    // Second resume on completed checkpoint is also a no-op
    expect(runSeed([...validArgs, '--resume'])).toContain('resuming at thread 13/13')
    expect(await readMessages()).toEqual(seededMessages)
  } finally {
    try {
      await withClient(async (client) => {
        if (organizationId) {
          await client.query(
            'delete from message_access_tokens where message_id in (select id from messages where tenant_id = $1 and organization_id = $2)',
            [tenantId, organizationId],
          )
          await client.query(
            'delete from message_objects where message_id in (select id from messages where tenant_id = $1 and organization_id = $2)',
            [tenantId, organizationId],
          )
          await client.query(
            'delete from message_recipients where message_id in (select id from messages where tenant_id = $1 and organization_id = $2)',
            [tenantId, organizationId],
          )
          await client.query(
            'delete from message_channel_inbox_states where tenant_id = $1 and organization_id = $2',
            [tenantId, organizationId],
          )
          await client.query(
            'delete from message_confirmations where tenant_id = $1 and organization_id = $2',
            [tenantId, organizationId],
          )
          await client.query(
            'delete from message_external_participants where tenant_id = $1 and organization_id = $2',
            [tenantId, organizationId],
          )
          await client.query(
            'delete from messages where tenant_id = $1 and organization_id = $2',
            [tenantId, organizationId],
          )

          const scope = { tenantId, organizationId }
          const perfProfile = PERF_PROFILES['perf-v1']
          const namespace = createSeedNamespace({
            suite: MESSAGE_SEED_SUITE,
            profile: perfProfile.id,
            seed: 42,
            scope,
          })
          const threadCount = resolveThreadCount(perfProfile, 'XS', 0.05)
          const recipientDayIds: string[] = []
          const emailWindowIds: string[] = []
          for (let threadIndex = 0; threadIndex < threadCount; threadIndex += 1) {
            const rootMsgId = rootMessageIdForThread(
              { profile: perfProfile, seed: 42, scope },
              threadIndex,
            )
            recipientDayIds.push(seedRecordId(namespace, 'ext-recipient-day', rootMsgId))
            emailWindowIds.push(seedRecordId(namespace, 'ext-email-window', threadIndex))
          }
          await client.query(
            'delete from message_external_recipient_days where tenant_id = $1 and id = any($2::uuid[])',
            [tenantId, recipientDayIds],
          )
          await client.query(
            'delete from message_external_email_windows where tenant_id = $1 and id = any($2::uuid[])',
            [tenantId, emailWindowIds],
          )
        }
        await client.query('delete from users where id = $1 and tenant_id = $2', [
          foreignUserId,
          foreignTenantId,
        ])
        await client.query('delete from tenants where id = $1', [foreignTenantId])
      })
      if (organizationId) {
        await deleteOrganizationIfExists(request, token, organizationId)
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
})
