import { getRequestScopeSlot } from '../di/request-scope'

/** Server-only causation for recursive automation. Never read this from event payloads. */
export type EventCausation = Readonly<{
  tenantId: string
  organizationId: string
  depth: number
  chain: readonly string[]
}>

const slot = Symbol.for('@open-mercato/shared.eventCausation')

function currentRequest() {
  return getRequestScopeSlot<{ value?: EventCausation }>(slot, () => ({}))
}

export function recordEventCausation(input: EventCausation): void {
  const request = currentRequest()
  if (request) request.value = Object.freeze({ ...input, chain: Object.freeze([...input.chain]) })
}

export function getEventCausation(): EventCausation | undefined {
  return currentRequest()?.value
}
