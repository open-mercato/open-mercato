import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { createQueue } from '@open-mercato/queue/factory'
import { registerDatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'
import { registerQueueProtection } from '@open-mercato/queue-provider-kit/payload-encryption'
import { createProtection, withQueueRotation } from '../dist/index.js'

const root = await mkdtemp(join(tmpdir(), 'om-queue-qa-'))
Object.assign(process.env, { QUEUE_BASE_DIR: root, QUEUE_STRATEGY: 'local', QUEUE_ROUTES: '',
  OM_ENABLE_ENTERPRISE_MODULES: 'true', TENANT_DATA_ENCRYPTION: 'true', NODE_ENV: 'test' })
delete process.env.OM_ENTERPRISE_QUEUE_ENCRYPTION_MODE
const tenantId = randomUUID()
const other = randomUUID()
const key = tenantId => ({ tenantId, key: randomBytes(32).toString('base64'), fetchedAt: Date.now() })
const current = new Map([tenantId, other, 'system:queue'].map(id => [id, key(id)]))
const previous = new Map()
const keys = async () => ({ requireWriteDek: id => current.get(id), getCurrentReadDek: id => current.get(id),
  getReadDeks: id => previous.has(id) ? [previous.get(id)] : [] })
registerDatabaseModuleDeclarations([{ moduleId: 'fixture', declarations: { jobProviders: [{
  matches: input => input.queue === 'fixture-system',
  resolve: async () => ({ kind: 'maintenance', tenantId: null, operation: 'fixture', source: 'scheduler' }),
}] } }])
const policy = createProtection(keys)
registerQueueProtection(policy)
const queue = createQueue('fixture', 'local')
const system = createQueue('fixture-system', 'local')
const file = join(root, 'fixture', 'queue.json')
const raw = () => readFile(file, 'utf8')
const data = { tenantId, secret: 'synthetic-business-value', nested: [1, true] }
const input = { tenantId, organizationId: null, dryRun: false, queueHold: {
  id: randomUUID(), windowId: randomUUID(), drainReport: { drained: true }, assertLive: async () => {},
} }
let rotations = 0
async function rotate() {
  assert.equal(JSON.parse(await raw()).some(job => job.payload.tenantId === tenantId), false)
  await assert.rejects(queue.enqueue(data), /MAINTENANCE/)
  previous.set(tenantId, current.get(tenantId))
  current.set(tenantId, key(tenantId))
  rotations++
}
const events = []
const warn = console.warn
const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')
let answer
console.warn = line => {
  const event = JSON.parse(line)
  events.push(event)
  if (process.env.OM_QUEUE_TEST_EVIDENCE === 'true') {
    const { code, count, deleted, remaining, routes } = event
    console.log(JSON.stringify({ code, count, deleted, remaining, routes }))
  }
  if (event.challenge && answer) setImmediate(() => process.stdin.write(answer(event) + '\n'))
}
after(async () => {
  console.warn = warn
  Object.defineProperty(process, 'stdin', stdin)
  await queue.close()
  await system.close()
  await rm(root, { recursive: true, force: true })
})

test('Local enqueue persists ciphertext and worker restores the typed payload', async () => {
  assert.equal(policy.mode, 'write')
  await queue.enqueue(data)
  assert.ok(!(await raw()).includes(data.secret))
  const received = []
  await queue.process(job => { received.push(job.payload) }, { limit: 1 })
  assert.deepEqual(received, [data])
  assert.deepEqual(JSON.parse(await raw()), [])
})
test('Missing tenant, unavailable key and unqualified transport refuse writes', async () => {
  await assert.rejects(queue.enqueue({}))
  await assert.rejects(queue.enqueue({ tenantId: randomUUID() }))
  await assert.rejects(policy.seal({ provider: 'unqualified', queue: 'fixture', id: '1' }, data))
  assert.deepEqual(JSON.parse(await raw()), [])
})
for (const provider of ['local', 'bullmq', ...['rabbitmq', 'sqs', 'azure-storage', 'gcp-pubsub', 'kafka'].map(p => '@open-mercato/enterprise-queue-' + p)]) {
  test(provider + ' host codec binds job, scope and version, rejects damaged data', async () => {
    const binding = { queue: 'fixture', provider, id: randomUUID() }
    const { payload, sealedPayload } = await policy.seal(binding, data)
    assert.deepEqual(await policy.open(binding, payload, sealedPayload), data)
    await assert.rejects(policy.open({ ...binding, id: randomUUID() }, payload, sealedPayload))
    await assert.rejects(policy.open(binding, { ...payload, tenantId: other }, sealedPayload))
    await assert.rejects(policy.open(binding, payload, sealedPayload.replace('omq:1:', 'omq:2:')))
    await assert.rejects(policy.open(binding, payload, sealedPayload.slice(0, -6)))
  })
}
test('Empty Local inventory permits synthetic key change under fence and historical read', async () => {
  const binding = { queue: 'fixture', provider: 'local', id: randomUUID() }
  const old = await policy.seal(binding, data)
  await withQueueRotation(input, rotate)
  assert.equal(rotations, 1)
  assert.deepEqual(await policy.open(binding, old.payload, old.sealedPayload), data)
})
test('Same coalescing key cannot collapse jobs across tenants or leak its value', async () => {
  const options = { coalesce: { key: 'synthetic-business-value' } }
  await queue.enqueue(data, options)
  await queue.enqueue(data, options)
  await queue.enqueue({ ...data, tenantId: other }, options)
  assert.ok(!(await raw()).includes(data.secret))
  const received = []
  await queue.process(job => { received.push(job.payload.tenantId) }, { limit: 5 })
  assert.deepEqual(received, [tenantId, other])
})
test('Persistent event declaration binds nested scope and chains a webhook job', async () => {
  const { databaseDeclarations } = await import('@open-mercato/events/modules/events/database')
  registerDatabaseModuleDeclarations([{ moduleId: 'events', declarations: databaseDeclarations }])
  const eventsQueue = createQueue('events', 'local')
  const webhook = createQueue('webhook-inbound-dispatch', 'local')
  const organizationId = randomUUID()
  const envelope = { event: 'fixture.received', options: { tenantId, organizationId }, payload: data }
  try {
    await assert.rejects(eventsQueue.enqueue({ ...envelope, payload: { tenantId: other } }))
    await eventsQueue.enqueue(envelope)
    const rawEvent = await readFile(join(root, 'events', 'queue.json'), 'utf8')
    assert.ok(!rawEvent.includes(data.secret))
    assert.equal(JSON.parse(rawEvent)[0].payload.organizationId, organizationId)
    await eventsQueue.process(job => webhook.enqueue({ ...job.payload.payload, organizationId }), { limit: 1 })
    const received = []
    await webhook.process(job => { received.push(job.payload) }, { limit: 1 })
    assert.deepEqual(received, [{ ...data, organizationId }])
  } finally { await eventsQueue.close(); await webhook.close() }
})
test('Waiting and delayed jobs block by default. Preview and stale approval change nothing', async () => {
  await queue.enqueue(data)
  await queue.enqueue(data, { delayMs: 90000 })
  await queue.enqueue({ ...data, tenantId: other })
  await system.enqueue({ task: 'synthetic' })
  const before = await raw()
  await withQueueRotation({ ...input, dryRun: true }, rotate)
  assert.equal(events.at(-1).count, 2)
  await assert.rejects(withQueueRotation(input, rotate), /NOT_EMPTY/)
  await assert.rejects(withQueueRotation({ ...input, organizationId: randomUUID() }, rotate), /UNKNOWN/)
  const stale = events.find(e => e.challenge).challenge
  Object.defineProperty(process, 'stdin', { configurable: true, value: new PassThrough() })
  answer = () => 'DISCARD ' + stale
  await assert.rejects(withQueueRotation({ ...input, discardQueueStdin: true }, rotate), /NOT_EMPTY/)
  assert.equal(await raw(), before)
  assert.equal(rotations, 1)
})
test('Missing fence, active producer, legacy data or approximate provider refuse rotation', async () => {
  const before = await raw()
  await assert.rejects(withQueueRotation({ ...input, queueHold: null }, rotate), /UNKNOWN/)
  await policy.admit(root, () => assert.rejects(withQueueRotation(input, rotate), /UNKNOWN/))
  await writeFile(file, '[{"id":"unknown","payload":{}}]')
  await assert.rejects(withQueueRotation(input, rotate), /UNKNOWN/)
  await writeFile(file, before)
  for (const route of ['async', 'rabbitmq', 'sqs', 'azure-storage', 'gcp-pubsub', 'kafka', 'future']) {
    process.env.QUEUE_STRATEGY = route
    await assert.rejects(withQueueRotation(input, rotate), /UNKNOWN/)
  }
  process.env.QUEUE_STRATEGY = 'local'
  assert.equal(await raw(), before)
  assert.equal(rotations, 1)
})
test('Cancellation after approval and a missing source key both leave the spool unchanged', async () => {
  const before = await raw()
  const controller = new AbortController()
  Object.defineProperty(process, 'stdin', { configurable: true, value: new PassThrough() })
  answer = event => 'DISCARD ' + event.challenge
  let checks = 0
  const queueHold = { ...input.queueHold, async assertLive() {
    if (++checks === 2) controller.abort()
  } }
  await assert.rejects(withQueueRotation({ ...input, queueHold, signal: controller.signal, discardQueueStdin: true }, rotate), /UNKNOWN/)
  assert.equal(checks, 2)
  await assert.rejects(withQueueRotation({ ...input, previousKey: randomBytes(32).toString('hex') }, rotate), /UNKNOWN/)
  assert.equal(await raw(), before)
  assert.equal(rotations, 1)
  Object.defineProperty(process, 'stdin', { configurable: true, value: new PassThrough() })
})

test('Current consent purges two affected jobs, proves zero, rotates and preserves tenant B and system', async () => {
  answer = event => 'DISCARD ' + event.challenge
  await withQueueRotation({ ...input, discardQueueStdin: true }, rotate)
  assert.equal(rotations, 2)
  assert.equal(events.at(-2).code, 'QUEUE_VERIFIED_EMPTY')
  assert.equal(events.at(-2).deleted, 2)
  const received = []
  for (const source of [queue, system]) await source.process(job => { received.push(job.payload) }, { limit: 5 })
  assert.deepEqual(received, [{ ...data, tenantId: other }, { task: 'synthetic' }])
  assert.ok(!JSON.stringify(events).includes(data.secret))
})

test('Changed inventory during approval refuses purge and preserves key custody', async () => {
  await queue.enqueue(data)
  const before = await raw()
  const original = current.get(tenantId)
  let checks = 0
  const queueHold = { ...input.queueHold, async assertLive() {
    if (++checks === 2) await writeFile(file, before + ' ')
  } }
  await assert.rejects(withQueueRotation({ ...input, queueHold, discardQueueStdin: true }, rotate), /UNKNOWN/)
  assert.equal(current.get(tenantId), original)
  assert.equal(await raw(), before + ' ')
})

test('BullMQ standalone producer and worker protect synthetic Redis records', { skip: !process.env.QUEUE_TEST_REDIS_URL, timeout: 30000 }, async () => {
  const url = new URL(process.env.QUEUE_TEST_REDIS_URL)
  assert.equal(url.hostname, '127.0.0.1')
  const name = 'synthetic-' + randomUUID()
  const { Queue } = await import('bullmq')
  const { bullMQOptions } = await import('@open-mercato/queue')
  const inspect = new Queue(name, bullMQOptions({ connection: { host: url.hostname, port: Number(url.port) } }))
  const options = { connection: { url: url.href }, attempts: 1 }
  const producer = createQueue(name, 'async', options)
  const worker = createQueue(name, 'async', options)
  try {
    const id = await producer.enqueue(data)
    const raw = (await inspect.getJob(id)).data
    assert.ok(raw.sealedPayload.startsWith('omq:1:'))
    assert.ok(!JSON.stringify(raw).includes(data.secret))
    process.env.QUEUE_STRATEGY = 'async'
    try {
      await assert.rejects(withQueueRotation({ ...input, discardQueueStdin: true }, rotate), /QUEUE_COVERAGE_UNKNOWN/)
      assert.deepEqual((await inspect.getJob(id)).data, raw)
    } finally { process.env.QUEUE_STRATEGY = 'local' }
    const result = Promise.withResolvers()
    await worker.process(job => { result.resolve(job.payload) })
    assert.deepEqual(await result.promise, data)
  } finally {
    await worker.close()
    await producer.close()
    await inspect.close()
  }
})

for (const suffix of ['rabbitmq', 'sqs', 'azure-storage', 'gcp-pubsub', 'kafka']) {
  test(suffix + ' external host fixture seals before publish, restores at dispatch and enforces encoded size', async () => {
    const fixture = fileURLToPath(new URL('./external.fixture.mjs', import.meta.url))
    await promisify(execFile)(process.execPath, [fixture, suffix], { timeout: 15000 })
  })
}

test('Enterprise coordinator refuses before backup, then scoped purge precedes verified synthetic DEK rotation', async () => {
  const { createEnterpriseRotationProtection } = await import('@open-mercato/enterprise/modules/backups/lib/rotation-verification/coordinator')
  const { encryptWithAesGcm, decryptWithAesGcmStrict } = await import('@open-mercato/shared/lib/encryption/aes')
  const directory = await mkdtemp(join(tmpdir(), 'om-rotation-qa-'))
  const source = current.get(tenantId)
  const target = key(tenantId)
  const artifact = key(tenantId)
  let value = encryptWithAesGcm(data.secret, source.key).raw
  const phases = []
  const kms = dek => ({ isHealthy: () => true, getTenantDek: async () => dek, createTenantDek: async () => assert.fail() })
  const providers = { provider: 'synthetic', kms: kms(target), previousKms: kms(source), async refresh() {} }
  const service = createEnterpriseRotationProtection({
    artifactRoot: join(directory, 'artifacts'), trustRoot: join(directory, 'trust'),
    async assertEntitlement() {}, providers: async () => providers,
    phase: name => phases.push(name),
    async dataset(_context, _providers, backupDigest) {
      return {
        async assertFence() { await input.queueHold.assertLive() },
        async binding() { return { database: 'fixture', scope: tenantId, schema: 'fixture', coverage: 'all', provider: providers.provider, backupDigest } },
        async keys() { return { source: source.key, target: target.key, provider: providers.provider } },
        async *rows() {
          yield { entity: 'public.custom_entities_storage', tenantId, organizationId: null, identity: ['fixture'],
            columns: [{ name: 'value', type: 'text', value: decryptWithAesGcmStrict(value, current.get(tenantId).key) }],
            metadata: { updated_at: '2026-01-01 00:00:00.000000+00' } }
        },
      }
    },
    recovery: {
      async create() { return { artifactPath: join(directory, 'fixture'), digest: 'a'.repeat(64), databaseBinding: 'fixture', consistency: 'quiesced', encrypted: true } },
      async verify() {},
    },
    async cipher() {
      return {
        async seal(bytes) { return Buffer.from(encryptWithAesGcm(Buffer.from(bytes).toString('base64'), artifact.key).raw) },
        async open(bytes) { return Buffer.from(decryptWithAesGcmStrict(Buffer.from(bytes).toString(), artifact.key), 'base64') },
      }
    },
    async report() {},
  })
  try {
    await queue.enqueue(data)
    answer = undefined
    Object.defineProperty(process, 'stdin', { configurable: true, value: new PassThrough() })
    await assert.rejects(service.protect(input, async () => assert.fail()), /NOT_EMPTY/)
    assert.deepEqual(phases, [])
    assert.equal(current.get(tenantId), source)
    answer = event => 'DISCARD ' + event.challenge
    await service.protect({ ...input, discardQueueStdin: true }, async pinned => {
      assert.equal(events.at(-1).code, 'QUEUE_VERIFIED_EMPTY')
      assert.deepEqual(phases, ['recovery', 'recovery-verification', 'baseline', 'rotating'])
      const decoded = decryptWithAesGcmStrict(value, (await pinned.previousKms.getTenantDek(tenantId)).key)
      value = encryptWithAesGcm(decoded, (await pinned.kms.getTenantDek(tenantId)).key).raw
      previous.set(tenantId, source)
      current.set(tenantId, target)
    })
    assert.equal(decryptWithAesGcmStrict(value, target.key), data.secret)
    assert.equal(events.at(-1).code, 'QUEUE_ROTATION_COMPLETE')
    await queue.enqueue(data)
    const received = []
    await queue.process(job => { received.push(job.payload) }, { limit: 1 })
    assert.deepEqual(received, [data])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('Fence loss after first removal reports partial purge and never rotates', async () => {
  const second = createQueue('fixture-two', 'local')
  try {
    await queue.enqueue(data)
    await second.enqueue(data)
    const old = current.get(tenantId)
    let checks = 0
    const queueHold = { ...input.queueHold, async assertLive() {
      if (++checks === 4) throw new Error('simulated hold loss')
    } }
    Object.defineProperty(process, 'stdin', { configurable: true, value: new PassThrough() })
    answer = event => 'DISCARD ' + event.challenge
    await assert.rejects(withQueueRotation({ ...input, queueHold, discardQueueStdin: true }, rotate), /PARTIAL_PURGE/)
    assert.equal(events.at(-1).deleted, 1)
    assert.equal(current.get(tenantId), old)
    assert.equal(JSON.parse(await readFile(join(root, 'fixture-two', 'queue.json'), 'utf8')).length, 1)
  } finally { await second.close() }
})
