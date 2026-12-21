export const EVENT_TRANSPORT_CONTRACT_VERSION = 1 as const

export type EventTransportEdition = 'oss' | 'enterprise'

export type EventTransportState = 'ready' | 'unavailable'

export type EventTransportLane = 'browser'

export type EventTransportMode = 'default' | 'explicit'

export type EventTransportErrorCode =
  | 'invalid_configuration'
  | 'invalid_registration'
  | 'not_registered'
  | 'incompatible_provider'
  | 'enterprise_required'
  | 'load_failed'
  | 'unavailable'
  | 'publish_failed'
  | 'timeout'

export class EventTransportError extends Error {
  readonly code: EventTransportErrorCode
  readonly providerId?: string
  readonly packageName?: string

  constructor(
    code: EventTransportErrorCode,
    message?: string,
    context?: { providerId?: string; packageName?: string; cause?: unknown },
  ) {
    super(
      message ?? formatDefaultEventTransportErrorMessage(code, context),
      context?.cause ? { cause: context.cause } : undefined,
    )
    this.name = 'EventTransportError'
    this.code = code
    this.providerId = context?.providerId
    this.packageName = context?.packageName
  }
}

export function isEventTransportError(error: unknown): error is EventTransportError {
  return error instanceof EventTransportError
    || (typeof error === 'object'
      && error !== null
      && (error as { name?: unknown }).name === 'EventTransportError'
      && typeof (error as { code?: unknown }).code === 'string')
}

function formatDefaultEventTransportErrorMessage(
  code: EventTransportErrorCode,
  context?: { providerId?: string; packageName?: string },
): string {
  const target = context?.providerId ?? context?.packageName
  const suffix = target ? ` (${target})` : ''
  switch (code) {
    case 'invalid_configuration':
      return `[internal] Invalid browser event transport configuration${suffix}.`
    case 'invalid_registration':
      return `[internal] Invalid browser event transport registration${suffix}.`
    case 'not_registered':
      return `[internal] Selected browser event transport is not registered in src/providers/event-transport.ts${suffix}.`
    case 'incompatible_provider':
      return `[internal] Selected browser event transport does not satisfy contract version ${EVENT_TRANSPORT_CONTRACT_VERSION}${suffix}.`
    case 'enterprise_required':
      return `[internal] Selected browser event transport requires OM_ENABLE_ENTERPRISE_MODULES=true${suffix}.`
    case 'load_failed':
      return `[internal] Failed to load browser event transport${suffix}.`
    case 'unavailable':
      return `[internal] Browser event transport is unavailable${suffix}.`
    case 'publish_failed':
      return `[internal] Browser event transport publish failed${suffix}.`
    case 'timeout':
      return `[internal] Browser event transport operation timed out${suffix}.`
  }
}

export interface EventTransportPackageMetadata {
  name: string
  version: string
  openMercato: {
    eventTransport: {
      contractVersion: number
      id?: string
      edition: string
    }
  }
}

export interface EventTransportSubscriptionHandle {
  readonly state: EventTransportState
  unsubscribe(): Promise<void>
}

export interface EventTransportHealthSnapshot {
  state: EventTransportState
  reasonCode?: string
}

export interface EventTransportRuntime {
  readonly id: string
  readonly namespace: string
  publish(
    serializedEnvelope: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void>
  subscribe(options: {
    onMessage: (serializedEnvelope: string) => void | Promise<void>
    onStateChange: (state: EventTransportState, reasonCode?: string) => void
    signal?: AbortSignal
  }): Promise<EventTransportSubscriptionHandle>
  healthcheck(options?: {
    signal?: AbortSignal
    timeoutMs?: number
  }): Promise<EventTransportHealthSnapshot>
  close(): Promise<void>
}

export interface EventTransportDefinition {
  readonly id: string
  readonly packageName: string
  readonly contractVersion: typeof EVENT_TRANSPORT_CONTRACT_VERSION
  readonly packageVersion: string
  readonly edition: EventTransportEdition
  createTransport(options: {
    settings?: unknown
    env?: Record<string, string | undefined>
    signal?: AbortSignal
  }): Promise<EventTransportRuntime> | EventTransportRuntime
}

export interface EventTransportRegistration {
  packageMetadata: EventTransportPackageMetadata
  load: () => Promise<EventTransportDefinition>
  settings?: () => unknown
}

export interface EventTransportManifest {
  eventTransportProviders: ReadonlyArray<EventTransportRegistration>
}

export type BrowserEventTransportSelection =
  | {
      mode: 'default'
      providerId: 'open-mercato/postgres'
    }
  | {
      mode: 'explicit'
      selector: string
    }

export interface BrowserEventTransportDiagnostics {
  mode: EventTransportMode
  providerId: string
  lane: EventTransportLane
  state: EventTransportState
  reasonCode?: string
}
