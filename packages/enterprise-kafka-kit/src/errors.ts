import { QueueDriverError, type QueueDriverErrorCode } from '@open-mercato/queue/driver'

export type KafkaErrorContext = {
  packageName?: string
  queueName?: string
}

export function kafkaError(
  code: QueueDriverErrorCode = 'unavailable',
  context: KafkaErrorContext = {},
): QueueDriverError {
  return new QueueDriverError(code, context)
}

export function mapKafkaError(
  error: unknown,
  fallbackCode: QueueDriverErrorCode = 'unavailable',
  context: KafkaErrorContext = {},
): QueueDriverError {
  if (error instanceof QueueDriverError) {
    return error
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new QueueDriverError(fallbackCode === 'publish_uncertain' ? 'publish_uncertain' : 'timeout', context)
  }
  return new QueueDriverError(fallbackCode, context)
}

export async function withKafkaAbort<T>(
  signal: AbortSignal,
  operation: () => Promise<T>,
  options: {
    abortCode?: QueueDriverErrorCode
    errorCode?: QueueDriverErrorCode
    context?: KafkaErrorContext
  } = {},
): Promise<T> {
  const abortCode = options.abortCode ?? 'timeout'
  const errorCode = options.errorCode ?? 'unavailable'
  const context = options.context ?? {}
  if (signal.aborted) {
    throw kafkaError(abortCode, context)
  }
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(kafkaError(abortCode, context))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([operation(), aborted])
  } catch (error) {
    if (signal.aborted) {
      throw kafkaError(abortCode, context)
    }
    throw mapKafkaError(error, errorCode, context)
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

export function redactKafkaErrorSummary(error: unknown): { name: string; code?: string } {
  if (error instanceof QueueDriverError) {
    return { name: error.name, code: error.code }
  }
  if (error instanceof Error) {
    const maybeCode = (error as { code?: unknown }).code
    return {
      name: error.name || 'Error',
      ...(typeof maybeCode === 'string' || typeof maybeCode === 'number'
        ? { code: String(maybeCode) }
        : {}),
    }
  }
  return { name: 'UnknownError' }
}
