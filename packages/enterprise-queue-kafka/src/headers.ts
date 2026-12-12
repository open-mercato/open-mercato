const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DECIMAL_EPOCH_MS_PATTERN = /^[0-9]{1,16}$/

export const HEADER_QUEUE = 'x-om-queue'
export const HEADER_JOB_ID = 'x-om-job-id'
export const HEADER_ATTEMPT = 'x-om-attempt'
export const HEADER_ENVELOPE_VERSION = 'x-om-envelope-version'
export const HEADER_RETRY_AT = 'x-om-retry-at'
export const HEADER_REDRIVEN_FROM_DLT = 'x-om-redriven-from-dlt'
export const HEADER_TRACEPARENT = 'traceparent'
export const HEADER_DLQ_REASON = 'x-om-dlq-reason'
export const HEADER_ORIGINAL_TOPIC = 'x-om-original-topic'
export const HEADER_ORIGINAL_PARTITION = 'x-om-original-partition'
export const HEADER_ORIGINAL_OFFSET = 'x-om-original-offset'
export const HEADER_FAILED_AT = 'x-om-failed-at'

export type ParsedEnvelopeMeta = {
  jobId?: string
  queueName?: string
  traceparent?: string
  partitionKey: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function asValidUuid(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return UUID_PATTERN.test(trimmed) ? trimmed.toLowerCase() : undefined
}

export function extractEnvelopeMeta(
  encoded: string,
  partitionKeyStrategy: 'job-id' | 'tenant-id',
): ParsedEnvelopeMeta {
  let parsed: unknown
  try {
    parsed = JSON.parse(encoded)
  } catch {
    return { partitionKey: '' }
  }
  const envelope = asRecord(parsed)
  if (!envelope) return { partitionKey: '' }

  const jobId = typeof envelope.id === 'string' && envelope.id.length > 0 ? envelope.id : undefined
  const queueName = typeof envelope.queueName === 'string' && envelope.queueName.length > 0 ? envelope.queueName : undefined
  const metadata = asRecord(envelope.metadata)
  const traceparent =
    typeof metadata?.traceparent === 'string' && metadata.traceparent.length > 0
      ? metadata.traceparent
      : undefined

  let partitionKey = jobId ?? ''
  if (partitionKeyStrategy === 'tenant-id') {
    const payload = asRecord(envelope.payload)
    const options = asRecord(payload?.options)
    const scope = asRecord(payload?.scope)
    const tenantId =
      asValidUuid(payload?.tenantId) ??
      asValidUuid(options?.tenantId) ??
      asValidUuid(scope?.tenantId)
    if (tenantId) {
      partitionKey = tenantId
    }
  }

  return { jobId, queueName, traceparent, partitionKey }
}

export function buildFreshPublishHeaders(
  queueName: string,
  meta: ParsedEnvelopeMeta,
  options: { redrivenFromDlt?: boolean } = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    [HEADER_QUEUE]: meta.queueName ?? queueName,
    [HEADER_JOB_ID]: meta.jobId ?? '',
    [HEADER_ATTEMPT]: '1',
    [HEADER_ENVELOPE_VERSION]: '1',
  }
  if (options.redrivenFromDlt) {
    headers[HEADER_REDRIVEN_FROM_DLT] = 'true'
  }
  if (meta.traceparent) {
    headers[HEADER_TRACEPARENT] = meta.traceparent
  }
  return headers
}

export function readHeaderValue(
  headers: Map<string, string> | Array<[string, string]> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined
  if (headers instanceof Map) {
    const direct = headers.get(name)
    if (direct !== undefined) return direct
    const lower = name.toLowerCase()
    for (const [headerKey, headerValue] of headers.entries()) {
      if (headerKey.toLowerCase() === lower) return headerValue
    }
    return undefined
  }
  const lower = name.toLowerCase()
  for (const [headerKey, headerValue] of headers) {
    if (headerKey.toLowerCase() === lower) return headerValue
  }
  return undefined
}

export function parseAttemptHeader(
  headers: Map<string, string> | Array<[string, string]> | undefined,
): number {
  const raw = readHeaderValue(headers, HEADER_ATTEMPT)
  if (!raw || !/^[1-9][0-9]{0,4}$/.test(raw)) return 1
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : 1
}

export function parseRetryAtHeader(
  headers: Map<string, string> | Array<[string, string]> | undefined,
): number | null {
  const raw = readHeaderValue(headers, HEADER_RETRY_AT)
  if (!raw || !DECIMAL_EPOCH_MS_PATTERN.test(raw)) return null
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null
  return parsed
}

export function buildRetryHeaders(
  sourceHeaders: Map<string, string> | Array<[string, string]> | undefined,
  queueName: string,
  nextAttempt: number,
  retryAtMs: number,
): Record<string, string> {
  const headers: Record<string, string> = {
    [HEADER_QUEUE]: readHeaderValue(sourceHeaders, HEADER_QUEUE) ?? queueName,
    [HEADER_JOB_ID]: readHeaderValue(sourceHeaders, HEADER_JOB_ID) ?? '',
    [HEADER_ATTEMPT]: String(nextAttempt),
    [HEADER_ENVELOPE_VERSION]: readHeaderValue(sourceHeaders, HEADER_ENVELOPE_VERSION) ?? '1',
    [HEADER_RETRY_AT]: String(retryAtMs),
  }
  const traceparent = readHeaderValue(sourceHeaders, HEADER_TRACEPARENT)
  if (traceparent) {
    headers[HEADER_TRACEPARENT] = traceparent
  }
  return headers
}

export function buildForwardedRetryWorkHeaders(
  retryHeaders: Map<string, string> | Array<[string, string]> | undefined,
  queueName: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    [HEADER_QUEUE]: readHeaderValue(retryHeaders, HEADER_QUEUE) ?? queueName,
    [HEADER_JOB_ID]: readHeaderValue(retryHeaders, HEADER_JOB_ID) ?? '',
    [HEADER_ATTEMPT]: String(parseAttemptHeader(retryHeaders)),
    [HEADER_ENVELOPE_VERSION]: readHeaderValue(retryHeaders, HEADER_ENVELOPE_VERSION) ?? '1',
  }
  const traceparent = readHeaderValue(retryHeaders, HEADER_TRACEPARENT)
  if (traceparent) {
    headers[HEADER_TRACEPARENT] = traceparent
  }
  return headers
}

export function buildDeadLetterHeaders(params: {
  sourceHeaders: Map<string, string> | Array<[string, string]> | undefined
  queueName: string
  reason: 'delivery_limit_exceeded' | 'quarantine'
  attempt: number
  originalTopic: string
  originalPartition: number
  originalOffset: bigint
  failedAt?: string
}): Record<string, string> {
  const headers: Record<string, string> = {
    [HEADER_QUEUE]: readHeaderValue(params.sourceHeaders, HEADER_QUEUE) ?? params.queueName,
    [HEADER_JOB_ID]: readHeaderValue(params.sourceHeaders, HEADER_JOB_ID) ?? '',
    [HEADER_ATTEMPT]: String(params.attempt),
    [HEADER_ENVELOPE_VERSION]: readHeaderValue(params.sourceHeaders, HEADER_ENVELOPE_VERSION) ?? '1',
    [HEADER_DLQ_REASON]: params.reason,
    [HEADER_ORIGINAL_TOPIC]: params.originalTopic,
    [HEADER_ORIGINAL_PARTITION]: String(params.originalPartition),
    [HEADER_ORIGINAL_OFFSET]: params.originalOffset.toString(),
    [HEADER_FAILED_AT]: params.failedAt ?? new Date().toISOString(),
  }
  const traceparent = readHeaderValue(params.sourceHeaders, HEADER_TRACEPARENT)
  if (traceparent) {
    headers[HEADER_TRACEPARENT] = traceparent
  }
  return headers
}
