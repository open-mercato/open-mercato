import { readFile } from 'node:fs/promises'
import type { Channel, ChannelModel } from 'amqplib'
import { QueueDriverError, type QueueDriverErrorCode } from '@open-mercato/queue/driver'
import { brokerIdentity, packageName, parseBrokerUrl, type RabbitMQSettings } from './settings'

export function error(code: QueueDriverErrorCode = 'unavailable'): QueueDriverError {
  return new QueueDriverError(code, { packageName })
}

export async function withAbort<Result>(
  signal: AbortSignal,
  operation: () => Result | Promise<Result>,
  abortCode: QueueDriverErrorCode = 'timeout',
): Promise<Result> {
  if (signal.aborted) throw error(abortCode)
  let abort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(error(abortCode))
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([aborted, Promise.resolve().then(() => {
      if (signal.aborted) throw error(abortCode)
      return operation()
    })])
  } catch (cause) {
    throw cause instanceof QueueDriverError ? cause : error()
  } finally {
    if (abort) signal.removeEventListener('abort', abort)
  }
}

function reportConnectionError(): void {
  // EventEmitter requires listeners for broker/socket errors. Error text stays private;
  // the awaiting operation or stopped consumer reports the sanitized host error.
}

function forceClose(connection: ChannelModel): void {
  const transport = connection.connection as typeof connection.connection & { stream?: { destroy(): void } }
  transport.stream?.destroy()
}

export async function closeConnection(connection: ChannelModel, signal: AbortSignal): Promise<void> {
  try {
    await withAbort(signal, () => connection.close())
  } catch {
    forceClose(connection)
  }
}

export function silenceChannelErrors(channel: Channel): void {
  channel.on('error', reportConnectionError)
}

export async function connectRoute(
  settings: RabbitMQSettings,
  secretEnv: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ChannelModel> {
  return withAbort(signal, async () => {
    let address: ReturnType<typeof parseBrokerUrl>
    try {
      address = parseBrokerUrl(process.env[secretEnv] ?? '', true)
    } catch {
      throw error('invalid_configuration')
    }
    if (brokerIdentity(address) !== brokerIdentity(settings.broker)) throw error('invalid_configuration')
    const caFile = settings.caFileEnv ? process.env[settings.caFileEnv] : undefined
    if (settings.caFileEnv && !caFile) throw error('invalid_configuration')
    const ca = caFile ? await readFile(caFile, { signal }) : undefined
    if (signal.aborted) throw error('timeout')
    const { connect } = await import('amqplib')
    if (signal.aborted) throw error('timeout')
    const connection = await connect({ ...address, heartbeat: 15 }, {
      timeout: timeoutMs,
      noDelay: true,
      rejectUnauthorized: true,
      ...(ca ? { ca } : {}),
    })
    connection.on('error', reportConnectionError)
    const version = connection.connection.serverProperties.version
    if (signal.aborted || !/^4\.3\.\d+(?:[+.-].*)?$/.test(version)) {
      await closeConnection(connection, signal)
      throw error(signal.aborted ? 'timeout' : 'incompatible_driver')
    }
    return connection
  })
}

export async function verifyTopology(channel: Channel, settings: RabbitMQSettings): Promise<void> {
  await channel.assertQueue(settings.deadLetter, {
    durable: true,
    messageTtl: settings.deadLetterRetentionMs,
    arguments: { 'x-queue-type': 'quorum', 'x-delivery-limit': -1 },
  })
  await channel.assertQueue(settings.source, {
    durable: true,
    deadLetterExchange: '',
    deadLetterRoutingKey: settings.deadLetter,
    arguments: {
      'x-queue-type': 'quorum',
      'x-overflow': 'reject-publish',
      'x-delivery-limit': settings.deliveryLimit,
      'x-dead-letter-strategy': 'at-least-once',
    },
  })
}
