import { createHmac } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeBackupStorageDriverContract } from '@open-mercato/enterprise-backup-storage-kit/conformance'
import {
  computeSshFingerprint,
  createSshDriverFromSessionFactory,
  parseKnownHostsContent,
  readSshSettingsFromEnv,
  sshBackupStorageDriver,
  verifyHostKeyAgainstKnownHosts,
  type SftpSessionLike,
} from '../index'

function createLocalFsSftpAdapter(supportsPosixRename = true): SftpSessionLike {
  return {
    supportsPosixRename,
    realpath: (p) => realpath(p),
    lstat: async (p) => {
      const st = await lstat(p)
      return {
        isDirectory: () => st.isDirectory(),
        isSymbolicLink: () => st.isSymbolicLink(),
        isFile: () => st.isFile(),
      }
    },
    readdir: async (p) => {
      const names = await readdir(p)
      const out = []
      for (const name of names) {
        const st = await lstat(join(p, name))
        out.push({
          filename: name,
          attrs: {
            isDirectory: () => st.isDirectory(),
            isSymbolicLink: () => st.isSymbolicLink(),
            isFile: () => st.isFile(),
          },
        })
      }
      return out
    },
    mkdir: async (p, mode = 0o700) => {
      await mkdir(p, { mode })
    },
    createWriteStream: (p, opts) => createWriteStream(p, { mode: opts?.mode ?? 0o600 }),
    createReadStream: (p) => createReadStream(p),
    posixRename: (src, dst) => rename(src, dst),
    unlink: (p) => unlink(p),
    rmdir: (p) => rmdir(p),
    close: async () => {},
  }
}

describe('@open-mercato/enterprise-backup-storage-ssh', () => {
  const prevEnterprise = process.env.OM_ENABLE_ENTERPRISE_MODULES
  const prevBackups = process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS
  let workDir: string

  beforeEach(async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS = 'true'
    workDir = await mkdtemp(join(tmpdir(), 'om-ssh-test-'))
    await chmod(workDir, 0o700)
  })

  afterEach(async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = prevEnterprise
    process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS = prevBackups
    await rm(workDir, { recursive: true, force: true })
  })

  it('verifies known_hosts raw keys with [host]:port, |1| hashes, and @revoked deny-first', () => {
    const keyA = Buffer.from('ssh-ed25519-raw-wire-key-A-0123456789')
    const keyB = Buffer.from('ssh-ed25519-raw-wire-key-B-9876543210')
    const salt = Buffer.from('0123456789abcdef0123')
    const hashed = `|1|${salt.toString('base64')}|${createHmac('sha1', salt).update('[backup.internal]:2222').digest('base64')}`

    const knownHosts = [
      `backup.example.com ssh-ed25519 ${keyA.toString('base64')}`,
      `${hashed} ssh-ed25519 ${keyB.toString('base64')}`,
      `@revoked backup.example.com ssh-ed25519 ${keyA.toString('base64')}`,
      `[alt.example.com]:2222 ssh-ed25519 ${keyA.toString('base64')}`,
    ].join('\n')

    const entries = parseKnownHostsContent(knownHosts)

    // @revoked MUST win even when a valid entry also exists
    expect(
      verifyHostKeyAgainstKnownHosts({
        entries,
        host: 'backup.example.com',
        port: 22,
        serverKey: keyA,
      }),
    ).toBe('revoked')

    // Hashed [host]:port matches
    expect(
      verifyHostKeyAgainstKnownHosts({
        entries,
        host: 'backup.internal',
        port: 2222,
        serverKey: keyB,
      }),
    ).toBe('accepted')

    // Bracketed [host]:port matches
    expect(
      verifyHostKeyAgainstKnownHosts({
        entries,
        host: 'alt.example.com',
        port: 2222,
        serverKey: keyA,
      }),
    ).toBe('accepted')

    // Wrong port or wrong key fails closed
    expect(
      verifyHostKeyAgainstKnownHosts({
        entries,
        host: 'alt.example.com',
        port: 22,
        serverKey: keyA,
      }),
    ).toBe('mismatch')
    expect(
      verifyHostKeyAgainstKnownHosts({
        entries,
        host: 'alt.example.com',
        port: 2222,
        serverKey: keyB,
      }),
    ).toBe('mismatch')
  })

  it('refuses loose-permission or symlinked custody files before reading', async () => {
    const keyFile = join(workDir, 'id_ed25519')
    const knownHostsFile = join(workDir, 'known_hosts')
    await writeFile(keyFile, 'KEY', { mode: 0o644 })
    await chmod(keyFile, 0o644)
    await writeFile(knownHostsFile, 'h ssh-ed25519 AAAA\n', { mode: 0o600 })

    await expect(
      sshBackupStorageDriver.create(
        {
          host: '127.0.0.1',
          port: 2222,
          username: 'backup',
          remoteDir: '/srv/backups',
          privateKeyFile: keyFile,
          knownHostsFile,
        },
        { logger: { debug() {}, info() {}, warn() {}, error() {} } },
      ),
    ).rejects.toThrow(/0600/)

    await chmod(keyFile, 0o600)
    const linkHosts = join(workDir, 'link_known_hosts')
    await symlink(knownHostsFile, linkHosts)

    await expect(
      sshBackupStorageDriver.create(
        {
          host: '127.0.0.1',
          port: 2222,
          username: 'backup',
          remoteDir: '/srv/backups',
          privateKeyFile: keyFile,
          knownHostsFile: linkHosts,
        },
        { logger: { debug() {}, info() {}, warn() {}, error() {} } },
      ),
    ).rejects.toThrow(/non-symlink/)
  })

  it('fails probe closed when remote server lacks posix-rename@openssh.com', async () => {
    const remoteRoot = join(workDir, 'remote')
    await mkdir(remoteRoot, { mode: 0o700 })
    const driver = createSshDriverFromSessionFactory(
      {
        host: 'backup.internal',
        port: 22,
        username: 'om',
        remoteDir: remoteRoot,
        privateKeyFile: '/tmp/key',
        knownHostsFile: '/tmp/kh',
      },
      async () => createLocalFsSftpAdapter(false),
    )
    const res = await driver.probe('write')
    expect(res.ok).toBe(false)
    expect(res.code).toBe('unsupported_server_extension')
  })

  it('refuses symlinked remote artifact directory in deleteArtifact and downloadArtifact', async () => {
    const remoteRoot = join(workDir, 'remote-root')
    const outsideDir = join(workDir, 'outside-secret')
    await mkdir(remoteRoot, { mode: 0o700 })
    await mkdir(outsideDir, { mode: 0o700 })
    await writeFile(join(outsideDir, 'manifest.json'), '{}', { mode: 0o600 })
    await symlink(outsideDir, join(remoteRoot, 'escaped-backup'))

    const driver = createSshDriverFromSessionFactory(
      {
        host: 'backup.internal',
        port: 22,
        username: 'om',
        remoteDir: remoteRoot,
        privateKeyFile: '/tmp/key',
        knownHostsFile: '/tmp/kh',
      },
      async () => createLocalFsSftpAdapter(true),
    )

    await expect(driver.deleteArtifact('escaped-backup')).rejects.toThrow(/symlink/i)
    const stagingDir = join(workDir, 'staging')
    await mkdir(stagingDir, { mode: 0o700 })
    await expect(driver.downloadArtifact('escaped-backup', stagingDir)).rejects.toThrow(/symlink/i)
    // Confirm outside file was NOT deleted
    const stillThere = await lstat(join(outsideDir, 'manifest.json'))
    expect(stillThere.isFile()).toBe(true)
  })

  it('produces canonical fingerprints normalizing host case and trailing slash', () => {
    const raw = readSshSettingsFromEnv({
      OM_BACKUP_SSH_HOST: 'Backup.Internal',
      OM_BACKUP_SSH_USER: 'om-backup',
      OM_BACKUP_SSH_REMOTE_DIR: '/srv/backups/',
      OM_BACKUP_SSH_PRIVATE_KEY_FILE: '/etc/om/key',
      OM_BACKUP_SSH_KNOWN_HOSTS_FILE: '/etc/om/kh',
    })
    const parsed = sshBackupStorageDriver.settingsSchema.safeParse(raw)
    expect(parsed.success).toBe(true)
    const fp1 = computeSshFingerprint({
      host: 'Backup.Internal',
      port: 22,
      username: 'om-backup',
      remoteDir: '/srv/backups/',
      privateKeyFile: '/a',
      knownHostsFile: '/b',
    })
    const fp2 = computeSshFingerprint({
      host: 'backup.internal',
      port: 22,
      username: 'other-user',
      remoteDir: '/srv/backups',
      privateKeyFile: '/c',
      knownHostsFile: '/d',
    })
    expect(fp1).toBe(fp2)
  })

  it('resolves the canonical descriptor without reading SSH custody files or opening a session', () => {
    const settings = {
      host: 'Backup.Internal',
      port: 2222,
      username: 'om',
      remoteDir: '/archive/',
      privateKeyFile: '/unused/test-private-key',
      knownHostsFile: '/unused/test-known-hosts',
    }
    const openSession = jest.fn()
    const { descriptor } = createSshDriverFromSessionFactory(settings, openSession)
    expect(sshBackupStorageDriver.resolveStaticDescriptor!(settings)).toEqual(descriptor)
    expect(descriptor.fingerprint).toBe(computeSshFingerprint(settings))
    expect(openSession).not.toHaveBeenCalled()
  })

  describeBackupStorageDriverContract('ssh (local SFTP adapter)', async () => {
    const remoteRoot = await mkdtemp(join(tmpdir(), 'om-ssh-remote-'))
    await chmod(remoteRoot, 0o700)
    const driver = createSshDriverFromSessionFactory(
      {
        host: 'backup.internal',
        port: 2222,
        username: 'om',
        remoteDir: remoteRoot,
        privateKeyFile: '/tmp/key',
        knownHostsFile: '/tmp/kh',
      },
      async () => createLocalFsSftpAdapter(true),
    )
    return {
      driver,
      cleanup: () => rm(remoteRoot, { recursive: true, force: true }),
    }
  })
})
