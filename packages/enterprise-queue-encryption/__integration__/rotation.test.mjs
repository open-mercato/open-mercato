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
test('Waiting and delayed jobs block by default. Preview and stale approval change nothing', async () => {
  await queue.enqueue(data)
  await queue.enqueue(data, { delayMs: 90000 })
  await queue.enqueue({ ...data, tenantId: other })
  await system.enqueue({ task: 'synthetic' })
  const before = await raw()
  await withQueueRotation({ ...input, dryRun: true }, rotate)
  assert.equal(events.at(-1).count, 2)
  await assert.rejects(withQueueRotation(input, rotate), /NOT_EMPTY/)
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
    const result = Promise.withResolvers()
    await worker.process(job => { result.resolve(job.payload) })
    assert.deepEqual(await result.promise, data)
  } finally {
    await worker.close()
    await producer.close()
    await inspect.close()
  }
})
