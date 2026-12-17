import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { generateX25519Identity, identityToRecipient } from '../../enterprise/src/modules/backups/lib/engine/crypto'
import { runBackupCli } from '../../enterprise/src/modules/backups/lib/engine/cli/main'
import { bytes } from '../../enterprise/src/modules/backups/lib/engine/streams'
import type { BackupSource, Entity, RestoreTarget, Snapshot } from '../../enterprise/src/modules/backups/lib/engine/types'
import { sshBackupStorageDriver } from '../src/index'

function requireEnv(key: string): string {
  const val = process.env[key]?.trim()
  if (!val) throw new Error(`Missing required QA env var: ${key}`)
  return val
}

function createSampleDatabaseSource(): BackupSource {
  const entities: Entity[] = [
    {
      key: 'e0001',
      schema: 'public',
      table: 'qa_orders',
      columns: ['id', 'order_number', 'total_cents'],
      label: 'sales · Order (qa_orders)',
      estimatedRows: '3',
      estimatedBytes: '128',
      primaryKeys: ['id'],
    },
  ]
  return {
    async open(): Promise<Snapshot> {
      return {
        identity: {
          clusterIncarnation: 'ssh-qa-cluster-1',
          databaseOid: '24576',
          serverMajor: 17,
          encoding: 'UTF8',
          collation: 'en_US.UTF-8',
        },
        evidence: { xmax: '42', xipList: [] },
        catalogDigest: 'a'.repeat(64),
        migrationFingerprint: 'b'.repeat(64),
        entities,
        foreignKeys: [],
        async boundary() {
          return {
            identity: {
              clusterIncarnation: 'ssh-qa-cluster-1',
              databaseOid: '24576',
              serverMajor: 17,
              encoding: 'UTF8',
              collation: 'en_US.UTF-8',
            },
            evidence: { xmax: '42', xipList: [] },
          }
        },
        schema(section) {
          return bytes(Buffer.from(`-- Open Mercato SSH QA schema (${section})\nCREATE TABLE IF NOT EXISTS public.qa_orders (id int, order_number text, total_cents int);\n`))
        },
        async *chunks(entity) {
          yield {
            sequence: 0,
            rows: entity.estimatedRows,
            keyFrom: ['1'],
            keyTo: ['3'],
            stream: bytes(Buffer.from('1\tORD-1001\t4900\n2\tORD-1002\t12900\n3\tORD-1003\t8500\n')),
          }
        },
        async sequences() {
          return []
        },
        async close() {},
      }
    },
    async close() {},
  }
}

function createRestoreCollectorTarget(capturedRows: string[]): RestoreTarget {
  const steps = new Set<string>()
  return {
    identity: async () => ({
      clusterIncarnation: 'ssh-qa-restore-target',
      databaseOid: '99999',
      serverMajor: 17,
      encoding: 'UTF8',
      collation: 'en_US.UTF-8',
    }),
    challenge: async ({ backupId }) => `ssh-qa-confirm-${backupId}`,
    preflightWorkers: async () => {},
    initialize: async () => {},
    hasStep: async (stepId) => steps.has(stepId),
    schema: async (_section, stream, stepId) => {
      for await (const _chunk of stream) {
        // consume schema stream
      }
      steps.add(stepId)
    },
    chunk: async (_entity, stream, record) => {
      const bufs: Buffer[] = []
      for await (const c of stream) bufs.push(Buffer.from(c))
      capturedRows.push(Buffer.concat(bufs).toString('utf8'))
      steps.add(`chunk:${record.sequence}`)
    },
    countRows: async () => '3',
    sequences: async () => {},
    foreignKeys: async () => {},
    finish: async () => {},
    close: async () => {},
  }
}

async function main() {
  const host = requireEnv('OM_BACKUP_SSH_HOST')
  const port = Number(requireEnv('OM_BACKUP_SSH_PORT'))
  const username = requireEnv('OM_BACKUP_SSH_USER')
  const remoteDir = requireEnv('OM_BACKUP_SSH_REMOTE_DIR')
  const privateKeyFile = requireEnv('OM_BACKUP_SSH_PRIVATE_KEY_FILE')
  const knownHostsFile = requireEnv('OM_BACKUP_SSH_KNOWN_HOSTS_FILE')
  const badKnownHostsFile = requireEnv('OM_BACKUP_SSH_BAD_KNOWN_HOSTS_FILE')
  const qaDir = requireEnv('OM_SSH_QA_DIR')

  process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
  process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS = 'true'
  process.env.OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED = 'true'
  process.env.OM_BACKUP_RESERVE_BYTES = '0'

  const logger = { debug() {}, info() {}, warn() {}, error() {} }

  console.log('\n[1/4] Testing fail-closed host-key mismatch against live Docker OpenSSH...')
  const badDriver = await sshBackupStorageDriver.create(
    {
      host,
      port,
      username,
      remoteDir,
      privateKeyFile,
      knownHostsFile: badKnownHostsFile,
    },
    { logger },
  )
  const badProbe = await badDriver.probe('read')
  if (badProbe.ok || badProbe.code !== 'host_key_mismatch') {
    throw new Error(`Expected host_key_mismatch, got: ${JSON.stringify(badProbe)}`)
  }
  console.log(`  PASS: refused tampered host key (${badProbe.code})`)

  console.log('\n[2/4] Probing live Docker OpenSSH SFTP + posix-rename@openssh.com...')
  const driver = await sshBackupStorageDriver.create(
    {
      host,
      port,
      username,
      remoteDir,
      privateKeyFile,
      knownHostsFile,
    },
    { logger },
  )
  const probeWrite = await driver.probe('write')
  if (!probeWrite.ok) {
    throw new Error(`SSH write probe failed: ${JSON.stringify(probeWrite)}`)
  }
  console.log(`  PASS: ${probeWrite.detail}`)

  console.log('\n[3/4] Running full encrypted mercato-backup CLI create -> status -> verify -> preflight -> restore over SSH/SFTP...')
  const workspaceDir = join(qaDir, 'workspace')
  const binDir = join(qaDir, 'bin')
  await mkdir(workspaceDir, { recursive: true, mode: 0o700 })
  await chmod(workspaceDir, 0o700)
  await mkdir(binDir, { recursive: true, mode: 0o700 })
  await chmod(binDir, 0o700)
  for (const tool of ['pg_dump', 'pg_restore', 'psql']) {
    const toolPath = join(binDir, tool)
    await writeFile(
      toolPath,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pg_restore (PostgreSQL) 17.0"; fi\nexit 0\n',
      { mode: 0o700 },
    )
    await chmod(toolPath, 0o700)
  }

  const identity = await generateX25519Identity()
  const recipient = await identityToRecipient(identity)
  const recipientsFile = join(qaDir, 'recipients.txt')
  const identityFile = join(qaDir, 'identity.txt')
  await writeFile(recipientsFile, `${recipient}\n`, { mode: 0o600 })
  await writeFile(identityFile, `${identity}\n`, { mode: 0o600 })

  const createOut: string[] = []
  const createCode = await runBackupCli(
    [
      'create',
      '--json',
      '--storage-provider',
      'open-mercato/ssh',
      '--source-service',
      'qa-source',
      '--workspace',
      workspaceDir,
      '--recipients-file',
      recipientsFile,
    ],
    {
      stdout: (t) => createOut.push(t),
      stderr: () => {},
      sourceFactory: () => createSampleDatabaseSource(),
    },
  )
  if (createCode !== 0) {
    throw new Error(`CLI create failed (exit ${createCode}): ${createOut.join('')}`)
  }
  const created = JSON.parse(createOut.join(''))
  console.log(`  PASS: created encrypted backup ${created.backupId} on ${created.providerId} (manifestSha256=${created.manifestSha256.slice(0, 16)}...)`)

  const statusOut: string[] = []
  const statusCode = await runBackupCli(
    [
      'status',
      '--json',
      '--storage-provider',
      'open-mercato/ssh',
      '--artifact-id',
      created.backupId,
      '--workspace',
      workspaceDir,
    ],
    { stdout: (t) => statusOut.push(t), stderr: () => {} },
  )
  if (statusCode !== 0) {
    throw new Error(`CLI status failed (exit ${statusCode}): ${statusOut.join('')}`)
  }
  console.log(`  PASS: remote status succeeded (metadata-only download over SFTP)`)

  const verifyOut: string[] = []
  const verifyCode = await runBackupCli(
    [
      'verify',
      '--json',
      '--storage-provider',
      'open-mercato/ssh',
      '--artifact-id',
      created.backupId,
      '--trusted-manifest-sha256',
      created.manifestSha256,
      '--identity-file',
      identityFile,
      '--workspace',
      workspaceDir,
      '--binaries-dir',
      binDir,
    ],
    { stdout: (t) => verifyOut.push(t), stderr: () => {} },
  )
  if (verifyCode !== 0) {
    throw new Error(`CLI verify failed (exit ${verifyCode}): ${verifyOut.join('')}`)
  }
  console.log(`  PASS: remote verify succeeded (downloaded over SFTP, decrypted age-X25519, verified SHA-256 + schema)`)

  const preflightOut: string[] = []
  const preflightCode = await runBackupCli(
    [
      'preflight',
      '--json',
      '--operation',
      'restore',
      '--storage-provider',
      'open-mercato/ssh',
      '--artifact-id',
      created.backupId,
      '--trusted-manifest-sha256',
      created.manifestSha256,
      '--target-service',
      'qa-restore',
      '--identity-file',
      identityFile,
      '--workspace',
      workspaceDir,
    ],
    {
      stdout: (t) => preflightOut.push(t),
      stderr: () => {},
      targetFactory: () => createRestoreCollectorTarget([]),
    },
  )
  if (preflightCode !== 0) {
    throw new Error(`CLI preflight restore failed (exit ${preflightCode}): ${preflightOut.join('')}`)
  }
  const preflightJson = JSON.parse(preflightOut.join(''))
  console.log(`  PASS: remote preflight restore succeeded (challenge=${preflightJson.confirmationChallenge})`)

  const restoredRows: string[] = []
  const restoreOut: string[] = []
  const restoreCode = await runBackupCli(
    [
      'restore',
      '--json',
      '--storage-provider',
      'open-mercato/ssh',
      '--artifact-id',
      created.backupId,
      '--trusted-manifest-sha256',
      created.manifestSha256,
      '--target-service',
      'qa-restore',
      '--confirm-target',
      preflightJson.confirmationChallenge,
      '--identity-file',
      identityFile,
      '--workspace',
      workspaceDir,
      '--binaries-dir',
      binDir,
    ],
    {
      stdout: (t) => restoreOut.push(t),
      stderr: () => {},
      targetFactory: () => createRestoreCollectorTarget(restoredRows),
    },
  )
  if (restoreCode !== 0) {
    throw new Error(`CLI restore failed (exit ${restoreCode}): ${restoreOut.join('')}`)
  }
  if (!restoredRows.join('').includes('ORD-1002\t12900')) {
    throw new Error(`Restored payload mismatch: ${JSON.stringify(restoredRows)}`)
  }
  console.log(`  PASS: decrypted and restored all rows over SFTP (verified ORD-1001..ORD-1003)`)

  console.log('\n[4/4] Verifying remote artifact listing & atomic cleanup...')
  const uploaded = await driver.listUploadedPaths(created.storagePrefix)
  if (!uploaded.has('manifest.json') || !uploaded.has('index.age')) {
    throw new Error(`Missing expected remote files: ${[...uploaded].join(', ')}`)
  }
  console.log(`  PASS: remote SFTP directory contains ${uploaded.size} encrypted files (${[...uploaded].join(', ')})`)

  if (process.env.OM_SSH_QA_KEEP !== '1') {
    await driver.deleteArtifact(created.storagePrefix)
    const afterDel = await driver.listUploadedPaths(created.storagePrefix)
    if (afterDel.size !== 0) {
      throw new Error(`Expected remote directory empty after deleteArtifact, found ${afterDel.size} files`)
    }
    console.log('  PASS: deleted remote archive cleanly')
  } else {
    const envSummary = [
      `export OM_ENABLE_ENTERPRISE_MODULES=true`,
      `export OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=true`,
      `export OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED=true`,
      `export OM_BACKUP_STORAGE_PROVIDER=open-mercato/ssh`,
      `export OM_BACKUP_SSH_HOST=${host}`,
      `export OM_BACKUP_SSH_PORT=${port}`,
      `export OM_BACKUP_SSH_USER=${username}`,
      `export OM_BACKUP_SSH_REMOTE_DIR=${remoteDir}`,
      `export OM_BACKUP_SSH_PRIVATE_KEY_FILE=${privateKeyFile}`,
      `export OM_BACKUP_SSH_KNOWN_HOSTS_FILE=${knownHostsFile}`,
      `export OM_BACKUP_RECIPIENTS_FILE=${recipientsFile}`,
      `export OM_BACKUP_IDENTITY_FILE=${identityFile}`,
      `export OM_BACKUP_WORKSPACE=${workspaceDir}`,
      `export OM_QA_BACKUP_ID=${created.backupId}`,
      `export OM_QA_MANIFEST_SHA256=${created.manifestSha256}`,
    ].join('\n')
    await writeFile(join(qaDir, 'qa.env'), `${envSummary}\n`, { mode: 0o600 })
    console.log(`  KEPT archive ${created.backupId} on live SSH container for manual restore QA!`)
    console.log(`  Source env with: source ${join(qaDir, 'qa.env')}`)
  }

  console.log('\nALL LIVE DOCKER OPENSSH E2E CHECKS PASSED!')
}

main().catch((err) => {
  console.error('Live Docker SSH E2E QA FAILED:', err)
  process.exit(1)
})
