import { createHash } from 'node:crypto'
import { z } from 'zod'
import { QueueDriverError, type QueuePreparedRoute } from '@open-mercato/queue/driver'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'

export const packageName = '@open-mercato/enterprise-queue-rabbitmq'

const queueName = z.string().regex(/^(?!amq\.)[a-zA-Z0-9._-]{1,200}$/)
const environmentKey = z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/)
const schema = z.strictObject({
  broker: z.string().min(1).max(512),
  source: queueName,
  deadLetter: queueName,
  urlEnv: environmentKey,
  consumerUrlEnv: environmentKey.optional(),
  operatorUrlEnv: environmentKey.optional(),
  caFileEnv: environmentKey.optional(),
  deliveryLimit: z.int().min(1).max(20).default(5),
  deadLetterRetentionMs: z.int().min(60_000).max(30 * 24 * 3600 * 1000).default(7 * 24 * 3600 * 1000),
  maxPayloadBytes: z.int().min(1).max(1024 * 1024).default(1024 * 1024),
})

type Broker = ReturnType<typeof parseBrokerUrl>

export type RabbitMQSettings = Omit<z.infer<typeof schema>, 'broker'> & {
  broker: Omit<Broker, 'username' | 'password'>
}

export function requireEnterprise(): void {
  if (!parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false)) {
    throw new QueueDriverError('enterprise_required', { packageName })
  }
}

export function parseBrokerUrl(raw: string, credentials: boolean) {
  const url = new URL(raw)
  const protocol = url.protocol === 'amqp:' ? 'amqp' : url.protocol === 'amqps:' ? 'amqps' : null
  const hostname = url.hostname.toLowerCase().replace(/^\[(.+)\]$/, '$1')
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(hostname)
  const port = url.port ? Number(url.port) : protocol === 'amqps' ? 5671 : 5672
  if (!protocol || !hostname || port < 1 || port > 65535 || !Number.isInteger(port)
    || (protocol === 'amqp' && !loopback) || url.hash || url.search
    || url.pathname.slice(1).includes('/')
    || (!credentials && (url.username || url.password))
    || (credentials && (!url.username || !url.password))) {
    throw new QueueDriverError('invalid_configuration', { packageName })
  }
  return {
    protocol,
    hostname,
    port,
    vhost: url.pathname.length <= 1 ? '/' : decodeURIComponent(url.pathname.slice(1)),
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  }
}

export function brokerIdentity(broker: RabbitMQSettings['broker']): string {
  return JSON.stringify([broker.protocol, broker.hostname, broker.port, broker.vhost])
}

export function prepareRabbitMQRoute(
  input: { queueName: string; settings: unknown },
): QueuePreparedRoute<RabbitMQSettings> {
  const context = { packageName, queueName: input.queueName }
  const parsed = schema.safeParse(input.settings)
  if (!parsed.success || parsed.data.source === parsed.data.deadLetter) {
    throw new QueueDriverError('invalid_route', context)
  }
  const { broker, ...settings } = parsed.data
  let address: RabbitMQSettings['broker']
  try {
    const { protocol, hostname, port, vhost } = parseBrokerUrl(broker, false)
    address = { protocol, hostname, port, vhost }
  } catch {
    throw new QueueDriverError('invalid_route', context)
  }
  if (settings.caFileEnv && address.protocol !== 'amqps') throw new QueueDriverError('invalid_route', context)
  const resource = (name: string) => createHash('sha256').update(JSON.stringify([brokerIdentity(address), name])).digest('hex')
  return {
    settings: { ...settings, broker: address },
    sourceIdentity: resource(settings.source),
    deadLetterIdentity: resource(settings.deadLetter),
    capabilities: {
      maxPayloadBytes: settings.maxPayloadBytes,
      maxDelayMs: 0,
      leaseRenewal: false,
      abandonment: false,
      deadLetter: 'guaranteed',
      deadLetterRetentionMs: settings.deadLetterRetentionMs,
      statusMetrics: ['ready', 'deadLetterReady', 'consumers'],
    },
  }
}
