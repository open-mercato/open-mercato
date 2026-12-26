// Usage: node packed.mjs /absolute/path/to/yarn-pack.tgz
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createQueue } from '@open-mercato/queue/factory'
import { queueProtection } from '@open-mercato/queue-provider-kit/payload-encryption'

if (process.argv[2] === '--fixture') {
  const { registerOrmEntities, getOrm } = await import('@open-mercato/shared/lib/db/mikro')
  const { EntitySchema } = await import('@mikro-orm/core')
  registerOrmEntities([new EntitySchema({ name: 'Fixture', properties: { id: { type: 'number', primary: true } } })])
  const [operation, expected, tenantId] = process.argv.slice(3)
  if (operation === 'missing') {
    await assert.rejects(queueProtection(), /NOT_READY/)
  } else {
    const data = { tenantId, value: 'fixture-secret' }
    assert.equal((await queueProtection())?.mode ?? 'oss', expected)
    const queue = createQueue('migration', 'local')
    try {
      if (operation === 'produce') {
        await queue.enqueue(data)
        const disk = await readFile(join(process.env.QUEUE_BASE_DIR, 'migration', 'queue.json'), 'utf8')
        assert.ok(!disk.includes(data.value))
        assert.equal(disk.includes('omq:1:'), expected === 'write')
      } else {
        const received = []
        await queue.process(job => { received.push(job.payload) }, { limit: 1 })
        assert.deepEqual(received, [data])
      }
    } finally {
      await queue.close()
      if (expected === 'write' || operation === 'consume') await (await getOrm()).close(true)
    }
  }
  console.log('PASS', operation, expected)
} else {
  const database = new URL(process.env.OM_ROTATION_TEST_DATABASE_URL)
  assert.equal(database.hostname, '127.0.0.1')
  assert.equal(database.search, '')
  assert.equal(database.protocol, 'postgres:')
  const directory = await mkdtemp(join(tmpdir(), 'om-packed-'))
  const tenant = randomUUID()
  const env = { NODE_ENV: 'test', QUEUE_BASE_DIR: join(directory, 'store'), QUEUE_STRATEGY: 'local',
    DATABASE_URL: database.href, TENANT_DATA_ENCRYPTION: 'true', TENANT_DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    QUEUE_PAYLOAD_ENCRYPTION_MODE: 'write', QUEUE_PAYLOAD_ENCRYPTION_KEY: randomBytes(32).toString('base64') }
  function run(operation, mode) {
    execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--fixture', operation, mode, tenant], {
      cwd: directory, timeout: 30000, stdio: 'inherit', env: { ...env, OM_ENABLE_ENTERPRISE_MODULES: String(mode !== 'oss'),
        ...(mode === 'compatibility' || mode === 'off' ? { OM_ENTERPRISE_QUEUE_ENCRYPTION_MODE: mode } : {}) },
    })
  }
  try {
    await writeFile(join(directory, 'package.json'), '{}')
    run('missing', 'write')
    const packages = join(directory, 'node_modules', '@open-mercato')
    const target = join(packages, 'enterprise-queue-encryption')
    await mkdir(target, { recursive: true })
    execFileSync('tar', ['xzf', resolve(process.argv[2]), '--strip-components=1', '-C', target])
    for (const peer of ['shared', 'queue-provider-kit']) await symlink(fileURLToPath(new URL('../../' + peer, import.meta.url)), join(packages, peer))
    run('produce', 'oss')
    run('consume', 'compatibility')
    run('produce', 'write')
    run('consume', 'compatibility')
    run('produce', 'write')
    run('consume', 'write')
    run('produce', 'write')
    run('consume', 'off')
  } finally { await rm(directory, { recursive: true, force: true }) }
}
