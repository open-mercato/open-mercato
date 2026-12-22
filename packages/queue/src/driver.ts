import type { AsyncQueueOptions, LocalQueueOptions, QueuedJob, QueueStrategyType } from './types'

export const QUEUE_DRIVER_CONTRACT_VERSION = 1

export type QueueDriverEdition = 'oss' | 'enterprise'

export type QueueDriverCapabilities = {
  maxPayloadBytes: number
  maxDelayMs: number
  delayGranularityMs?: number
  leaseRenewal: boolean
  abandonment: boolean
  deadLetter: 'none' | 'best-effort' | 'guaranteed'
  deadLetterRetentionMs?: number
  statusMetrics: readonly string[]
}

export type QueuePreparedRoute<Settings = unknown> = {
  settings: Settings
  sourceIdentity: string
  deadLetterIdentity?: string
  exclusiveIdentities?: readonly string[]
  capabilities: QueueDriverCapabilities
}

export type QueueDriverEnvelope<Payload = unknown> = QueuedJob<Payload> & {
  version: typeof QUEUE_DRIVER_CONTRACT_VERSION
  queueName: string
  availableAt?: string
}

export type QueueDriverDisposition = 'ack' | 'retry' | 'quarantine'

export type QueueDriverOperation = { signal: AbortSignal }

export type QueueDriverConsumer = {
  close(options: QueueDriverOperation): Promise<void>
  stopped: Promise<void>
}

export type QueueDriverConsumerOptions = QueueDriverOperation & {
  concurrency: number
  deliver(encoded: string, attempt: number): Promise<QueueDriverDisposition>
}

export type QueueDriverContext<Settings> = QueueDriverOperation & {
  routes: ReadonlyMap<string, QueuePreparedRoute<Settings>>
  timeoutMs: number
}

export type QueueRedriveDelivery = {
  publishing(destination: 'source' | 'quarantine'): void
  accepted(): void
  requestRemoval(): void
  removalRequestCompleted(): void
  leaveUnacknowledged(): void
}

export type QueueRedriveOptions = QueueDriverOperation & {
  limit: number
  isRecoverable(encoded: string): boolean
  observeDelivery?(encoded: string | null): QueueRedriveDelivery
}

export type QueueRedriveProgress = {
  observed: number
  acceptedTransfers: number
  acceptedQuarantineTransfers: number
  removalRequested: number
  /** The transport call returned successfully. Broker settlement remains transport-specific. */
  removalRequestsCompleted: number
  leftUnacknowledged: number
  uncertainPublications: number
  observedWithoutCompletedRemovalRequest: number
  deliveries: ReadonlyArray<{
    jobId?: string
    destination?: 'source' | 'quarantine'
    publication: 'not_attempted' | 'uncertain' | 'accepted'
    removalRequest: 'not_requested' | 'outcome_unknown' | 'completed'
    leftUnacknowledged: boolean
  }>
}

export type QueueDriverRuntime<Settings = unknown> = {
  publish(route: QueuePreparedRoute<Settings>, encoded: string, options: QueueDriverOperation & { delayMs: number }): Promise<void>
  startConsumer(route: QueuePreparedRoute<Settings>, options: QueueDriverConsumerOptions): Promise<QueueDriverConsumer>
  status?(route: QueuePreparedRoute<Settings>, options: QueueDriverOperation): Promise<Record<string, number | null>>
  redrive?(route: QueuePreparedRoute<Settings>, options: QueueRedriveOptions): Promise<number>
  close(options: QueueDriverOperation): Promise<void>
}

export type QueueDriverDefinition<Settings = unknown> = {
  contractVersion: typeof QUEUE_DRIVER_CONTRACT_VERSION
  edition: QueueDriverEdition
  packageVersion: string
  prepareRoute(input: { queueName: string; settings: unknown }): QueuePreparedRoute<Settings>
  createDriver(context: QueueDriverContext<Settings>): QueueDriverRuntime<Settings> | Promise<QueueDriverRuntime<Settings>>
}

export type QueueDriverPackageMetadata = {
  name: string
  version: string
  openMercato: { queueDriver: { contractVersion: typeof QUEUE_DRIVER_CONTRACT_VERSION; edition: QueueDriverEdition } }
}

type QueueProviderPackageRegistration = {
  packageMetadata: unknown
  load: () => Promise<unknown>
}

export type QueueDefaultProviderRegistration<Strategy extends QueueStrategyType = QueueStrategyType> =
  QueueProviderPackageRegistration & {
    strategy: Strategy
    settings?: () => Strategy extends 'local' ? LocalQueueOptions : AsyncQueueOptions
  }

export type QueueProviderRegistration =
  | (QueueProviderPackageRegistration & { strategy?: never; settings?: never })
  | QueueDefaultProviderRegistration<'local'>
  | QueueDefaultProviderRegistration<'async'>

export type QueueRouteRequirements = {
  delayMs?: number
  leaseRenewal?: boolean
  abandonment?: boolean
  deadLetter?: 'required' | 'guaranteed'
  minimumDeadLetterRetentionMs?: number
}

export type QueueProviderManifest = {
  queueProviders: readonly QueueProviderRegistration[]
  queueRouteQualifications?: Readonly<Record<string, QueueRouteRequirements>>
}

export function defineQueueProviderRegistration<Registration extends QueueProviderRegistration>(
  registration: Registration,
): Registration {
  return registration
}

export function defineQueueDriver<Settings>(definition: QueueDriverDefinition<Settings>): QueueDriverDefinition<Settings> {
  return definition
}

export type QueueDriverErrorCode =
  | 'invalid_configuration'
  | 'invalid_registration'
  | 'not_registered'
  | 'enterprise_required'
  | 'load_failed'
  | 'incompatible_driver'
  | 'invalid_route'
  | 'incompatible_route'
  | 'invalid_envelope'
  | 'payload_too_large'
  | 'unsupported_delay'
  | 'not_ready'
  | 'unavailable'
  | 'timeout'
  | 'publish_uncertain'
  | 'unsupported_operation'

const messages: Record<QueueDriverErrorCode, string> = {
  invalid_configuration: 'Set QUEUE_STRATEGY and QUEUE_ROUTES to a valid queue provider configuration.',
  invalid_registration: 'Repair duplicate or malformed registrations in src/providers/queue.ts.',
  not_registered: 'Install and register the selected queue driver in src/providers/queue.ts, then regenerate and restart.',
  enterprise_required: 'Activate Enterprise before selecting this queue driver.',
  load_failed: 'The queue driver could not be loaded. Check the deployment package and restart.',
  incompatible_driver: 'The queue driver export does not match its registered package metadata. Repack or regenerate and restart.',
  invalid_route: 'The queue route is unqualified, malformed, reserved or aliases another broker resource.',
  incompatible_route: 'The queue driver route lacks a capability required by the workload.',
  invalid_envelope: 'The queue message is invalid.',
  payload_too_large: 'The queue message exceeds the configured route size limit.',
  unsupported_delay: 'The queue driver does not support the requested delay.',
  not_ready: 'Initialize queue providers before using this route.',
  unavailable: 'The queue driver operation could not complete.',
  timeout: 'The queue driver operation timed out.',
  publish_uncertain: 'The queue publication outcome is uncertain. Reconcile before retrying with the same job ID.',
  unsupported_operation: 'The queue route does not support this operation.',
}

export class QueueDriverError extends Error {
  readonly code: QueueDriverErrorCode

  constructor(code: QueueDriverErrorCode, context: { packageName?: string; queueName?: string } = {}) {
    const names = [context.packageName, context.queueName].filter((name) => name && /^[a-zA-Z0-9@_.\/-]{1,214}$/.test(name))
    super(`[internal] ${names.length ? `[${names.join(' / ')}] ` : ''}${messages[code]}`)
    this.name = 'QueueDriverError'
    this.code = code
  }
}

export class QueueRedriveError extends QueueDriverError {
  constructor(
    code: QueueDriverErrorCode,
    /** A snapshot of reported deliveries. Null means the provider reported no deliveries. */
    readonly progress: QueueRedriveProgress | null,
    context: { packageName?: string; queueName?: string } = {},
  ) {
    super(code, context)
    this.name = 'QueueRedriveError'
  }
}

export class QueueProducerRouteError extends QueueDriverError {
  constructor(queueName: string) {
    super('invalid_route', { queueName })
    this.name = 'QueueProducerRouteError'
    this.message = `[internal] Queue "${queueName}" is routed to an external driver, but its producer uses createModuleQueue. Publish with createRoutedQueueProducer or remove the queue from QUEUE_ROUTES.`
  }
}
