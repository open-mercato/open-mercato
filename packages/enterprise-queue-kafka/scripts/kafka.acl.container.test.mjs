import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { it } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { GenericContainer, Wait } from 'testcontainers'
import {
  Admin,
  AclOperations,
  AclPermissionTypes,
  Producer,
  ProduceAcks,
  ResourcePatternTypes,
  ResourceTypes,
  stringSerializers,
} from '@platformatic/kafka'
import { queueDriver } from '../dist/index.js'
import { waitForKafkaGroupCoordinator } from './kafka-group-readiness.mjs'

async function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolve(address.port))
    })
    server.on('error', reject)
  })
}

it('forwards retries under secured least-privilege worker ACLs', { timeout: 120_000 }, async () => {
  const previousEnvironment = new Map()
  const fixtureEnvironment = {
    OM_ENABLE_ENTERPRISE_MODULES: 'true',
    TEST_KAFKA_WEB_USER: 'web',
    TEST_KAFKA_WEB_PASS: ' web secret ',
    TEST_KAFKA_WORKER_USER: 'worker',
    TEST_KAFKA_WORKER_PASS: ' worker secret ',
  }
  for (const [key, value] of Object.entries(fixtureEnvironment)) {
    previousEnvironment.set(key, process.env[key])
    process.env[key] = value
  }

  let container
  let admin
  let workerProducer
  let runtime
  let consumer
  try {
    const port = await allocateFreePort()
    const clusterId = 'MkU3OEVBNTcwNTJENDM2Qk'
    container = await new GenericContainer(process.env.OM_KAFKA_TEST_IMAGE || 'apache/kafka:3.9.1')
      .withExposedPorts({ container: port, host: port })
      .withEnvironment({
        KAFKA_NODE_ID: '1',
        KAFKA_PROCESS_ROLES: 'broker,controller',
        KAFKA_LISTENERS: `AUTH://0.0.0.0:${port},CONTROLLER://0.0.0.0:9093`,
        KAFKA_ADVERTISED_LISTENERS: `AUTH://127.0.0.1:${port}`,
        KAFKA_CONTROLLER_LISTENER_NAMES: 'CONTROLLER',
        KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: 'CONTROLLER:PLAINTEXT,AUTH:SASL_PLAINTEXT',
        KAFKA_INTER_BROKER_LISTENER_NAME: 'AUTH',
        KAFKA_CONTROLLER_QUORUM_VOTERS: '1@localhost:9093',
        KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: '1',
        KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: '1',
        KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: '1',
        KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS: '0',
        KAFKA_AUTO_CREATE_TOPICS_ENABLE: 'false',
        KAFKA_SASL_ENABLED_MECHANISMS: 'PLAIN',
        KAFKA_SASL_MECHANISM_INTER_BROKER_PROTOCOL: 'PLAIN',
        KAFKA_LISTENER_NAME_AUTH_PLAIN_SASL_JAAS_CONFIG: 'org.apache.kafka.common.security.plain.PlainLoginModule required username="admin" password="admin-test" user_admin="admin-test" user_web=" web secret " user_worker=" worker secret ";',
        KAFKA_AUTHORIZER_CLASS_NAME: 'org.apache.kafka.metadata.authorizer.StandardAuthorizer',
        KAFKA_SUPER_USERS: 'User:admin;User:ANONYMOUS',
        KAFKA_ALLOW_EVERYONE_IF_NO_ACL_FOUND: 'false',
        CLUSTER_ID: clusterId,
      })
      .withWaitStrategy(Wait.forLogMessage(/Kafka Server started/))
      .withStartupTimeout(90_000)
      .start()

    const brokers = [`127.0.0.1:${port}`]
    admin = new Admin({ bootstrapBrokers: brokers, sasl: { mechanism: 'PLAIN', username: 'admin', password: 'admin-test' } })
    const prefix = `om.acl.${randomUUID().slice(0, 8)}`
    const topic = `${prefix}.work`
    const retryTopic = `${prefix}.retry`
    const deadLetterTopic = `${prefix}.dlt`
    const consumerGroup = `${prefix}.workers`
    await admin.createTopics({ topics: [topic, retryTopic, deadLetterTopic].map((name) => ({ topic: name, partitions: 1, replicas: 1 })) })
    await waitForKafkaGroupCoordinator(admin, [consumerGroup, `${consumerGroup}.retry`])

    const acl = (principal, resourceType, resourceName, operation) => ({
      resourceType,
      resourceName,
      resourcePatternType: ResourcePatternTypes.LITERAL,
      principal: `User:${principal}`,
      host: '*',
      operation,
      permissionType: AclPermissionTypes.ALLOW,
    })
    await admin.createAcls({ creations: [
      acl('web', ResourceTypes.TOPIC, topic, AclOperations.WRITE),
      acl('web', ResourceTypes.TOPIC, topic, AclOperations.DESCRIBE),
      acl('web', ResourceTypes.CLUSTER, 'kafka-cluster', AclOperations.IDEMPOTENT_WRITE),
      ...[topic, retryTopic].flatMap((name) => [AclOperations.READ, AclOperations.DESCRIBE].map((operation) => acl('worker', ResourceTypes.TOPIC, name, operation))),
      ...[retryTopic, deadLetterTopic].map((name) => acl('worker', ResourceTypes.TOPIC, name, AclOperations.WRITE)),
      ...[consumerGroup, `${consumerGroup}.retry`].flatMap((name) => [AclOperations.READ, AclOperations.DESCRIBE].map((operation) => acl('worker', ResourceTypes.GROUP, name, operation))),
      acl('worker', ResourceTypes.CLUSTER, 'kafka-cluster', AclOperations.IDEMPOTENT_WRITE),
    ] })

    workerProducer = new Producer({
      bootstrapBrokers: brokers,
      sasl: { mechanism: 'PLAIN', username: 'worker', password: fixtureEnvironment.TEST_KAFKA_WORKER_PASS },
      acks: ProduceAcks.ALL,
      serializers: stringSerializers,
      requestTimeout: 5_000,
      retries: 0,
    })
    await assert.rejects(() => workerProducer.send({ messages: [{ topic, value: 'requires-work-write' }] }), (error) => Boolean(error.findBy?.('message', 'Topic authorization failed.')))
    await admin.createAcls({ creations: [acl('worker', ResourceTypes.TOPIC, topic, AclOperations.WRITE)] })

    const route = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: {
        brokers,
        expectedClusterId: clusterId,
        tls: false,
        topic,
        retryTopic,
        deadLetterTopic,
        consumerGroup,
        retryDelayMs: 1_000,
        deliveryLimit: 2,
        sessionTimeoutMs: 6_000,
        heartbeatIntervalMs: 1_500,
        auth: { sasl: { mechanism: 'plain', usernameEnv: 'TEST_KAFKA_WEB_USER', passwordEnv: 'TEST_KAFKA_WEB_PASS' } },
        consumerAuth: { sasl: { mechanism: 'plain', usernameEnv: 'TEST_KAFKA_WORKER_USER', passwordEnv: 'TEST_KAFKA_WORKER_PASS' } },
      },
    })
    runtime = await queueDriver.createDriver({ routes: new Map([['example-todos-bulk-complete', route]]), signal: AbortSignal.timeout(10_000), timeoutMs: 10_000 })
    const attempts = []
    consumer = await runtime.startConsumer(route, {
      signal: AbortSignal.timeout(10_000),
      concurrency: 1,
      deliver: async (encoded, attempt) => {
        assert.equal(JSON.parse(encoded).id, 'acl-job')
        attempts.push(attempt)
        return attempt === 1 ? 'retry' : 'ack'
      },
    })
    await runtime.publish(route, JSON.stringify({ version: 1, queueName: 'example-todos-bulk-complete', id: 'acl-job', createdAt: new Date().toISOString(), payload: {} }), { delayMs: 0, signal: AbortSignal.timeout(10_000) })
    const deadline = AbortSignal.timeout(15_000)
    while (attempts.length < 2 && !deadline.aborted) await wait(50)
    assert.deepEqual(attempts, [1, 2])
  } finally {
    await Promise.allSettled([
      consumer?.close({ signal: AbortSignal.timeout(5_000) }),
      runtime?.close({ signal: AbortSignal.timeout(5_000) }),
      workerProducer?.close(true),
      admin?.close(),
    ])
    try {
      await container?.stop({ remove: true, removeVolumes: true })
    } finally {
      for (const [key, value] of previousEnvironment) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }
})
