import { z } from 'zod'
import { anchorIdSchema } from '@open-mercato/shared/lib/guided-tours/anchor'

export const GUIDED_TOUR_PROTOCOL = 'om-guided-tour'
export const GUIDED_TOUR_PROTOCOL_VERSION = 1
export const PROTOCOL_ID_MAX_LENGTH = 64
export const PROTOCOL_PARAM_VALUE_MAX_LENGTH = 64
export const PROTOCOL_TITLE_MAX_LENGTH = 120
export const PROTOCOL_BODY_MAX_LENGTH = 1000
const ROUTE_MAX_LENGTH = 512

const messageIdSchema = z.string().min(1).max(PROTOCOL_ID_MAX_LENGTH)
const replyToSchema = z.string().max(PROTOCOL_ID_MAX_LENGTH)

export const protocolEnvelopeSchema = z.object({
  protocol: z.literal(GUIDED_TOUR_PROTOCOL),
  v: z.literal(GUIDED_TOUR_PROTOCOL_VERSION),
  id: messageIdSchema,
  replyTo: replyToSchema.optional(),
  type: z.string().max(64),
  payload: z.unknown(),
})

export type ProtocolEnvelope = z.infer<typeof protocolEnvelopeSchema>

export const protocolParamsSchema = z.record(
  z.string().min(1).max(PROTOCOL_PARAM_VALUE_MAX_LENGTH),
  z.union([z.string().max(PROTOCOL_PARAM_VALUE_MAX_LENGTH), z.number().finite()]),
)

export type ProtocolParams = z.infer<typeof protocolParamsSchema>

const protocolAnchorSchema = anchorIdSchema.max(128)
export const blockModeSchema = z.enum(['none', 'outside', 'all'])
export const variantSchema = z.enum(['spotlight', 'pulse'])
export const placementSchema = z.enum(['auto', 'top', 'right', 'bottom', 'left'])
export const advanceOnSchema = z.enum(['click', 'none'])

export type BlockMode = z.infer<typeof blockModeSchema>

const pathnameSchema = z
  .string()
  .min(1)
  .max(ROUTE_MAX_LENGTH)
  .refine((value) => value.startsWith('/') && !value.includes('?') && !value.includes('#'), {
    message: 'Expected a pathname without query string or hash',
  })

const routeSchema = pathnameSchema

export const inboundPayloadSchemas = {
  'tour.hello': z.object({ hostVersion: z.string().min(1).max(64) }).strict(),
  'tour.highlight': z
    .object({
      anchor: protocolAnchorSchema,
      params: protocolParamsSchema.optional(),
      title: z.string().max(PROTOCOL_TITLE_MAX_LENGTH).optional(),
      body: z.string().max(PROTOCOL_BODY_MAX_LENGTH).optional(),
      placement: placementSchema.optional(),
      block: blockModeSchema.optional(),
      variant: variantSchema.optional(),
      advanceOn: advanceOnSchema.optional(),
    })
    .strict(),
  'tour.clear': z.object({}).strict(),
  'tour.navigate': z.object({ route: routeSchema, params: protocolParamsSchema.optional() }).strict(),
  'tour.setBlocking': z.object({ block: blockModeSchema }).strict(),
  'tour.ping': z.object({}).strict(),
} as const

export type InboundType = keyof typeof inboundPayloadSchemas
export type InboundPayloads = { [K in InboundType]: z.infer<(typeof inboundPayloadSchemas)[K]> }
export type InboundMessage = {
  [K in InboundType]: { id: string; replyTo?: string; type: K; payload: InboundPayloads[K] }
}[InboundType]

export const PROTOCOL_ERROR_CODES = [
  'unsupported',
  'invalid_payload',
  'unknown_anchor',
  'route_not_allowed',
  'not_ready',
  'blocking_timeout',
] as const

export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number]

export const PROTOCOL_ERROR_MESSAGES: Record<ProtocolErrorCode, string> = {
  unsupported: 'Unsupported message type or protocol version',
  invalid_payload: 'Message payload failed validation',
  unknown_anchor: 'Anchor is not registered',
  route_not_allowed: 'Route is not in the navigation allowlist',
  not_ready: 'Guided tour runtime is not ready',
  blocking_timeout: 'Blocking was lifted after the host stopped responding',
}

const emptyPayloadSchema = z.object({}).strict()

export const outboundPayloadSchemas = {
  'tour.ready': z
    .object({
      moduleVersion: z.string().min(1).max(64),
      route: routeSchema,
      anchors: z.array(protocolAnchorSchema).max(1000),
    })
    .strict(),
  'tour.highlighted': z.object({ anchor: protocolAnchorSchema, params: protocolParamsSchema }).strict(),
  'tour.anchorMissing': z
    .object({ anchor: protocolAnchorSchema, params: protocolParamsSchema, route: routeSchema })
    .strict(),
  'tour.anchorClicked': z.object({ anchor: protocolAnchorSchema, params: protocolParamsSchema }).strict(),
  'tour.routeChanged': z.object({ route: routeSchema, path: pathnameSchema }).strict(),
  'tour.dismissed': z.object({ anchor: protocolAnchorSchema }).strict(),
  'tour.cleared': emptyPayloadSchema,
  'tour.blockingChanged': emptyPayloadSchema,
  'tour.pong': emptyPayloadSchema,
  'tour.error': z
    .object({
      code: z.enum(PROTOCOL_ERROR_CODES),
      message: z.string(),
      replyTo: replyToSchema.optional(),
    })
    .strict()
    .refine((value) => value.message === PROTOCOL_ERROR_MESSAGES[value.code], {
      message: 'Error message must be the fixed message for its code',
    }),
} as const

export type OutboundType = keyof typeof outboundPayloadSchemas
export type OutboundPayloads = { [K in OutboundType]: z.infer<(typeof outboundPayloadSchemas)[K]> }
export type OutboundMessage<K extends OutboundType = OutboundType> = {
  protocol: typeof GUIDED_TOUR_PROTOCOL
  v: typeof GUIDED_TOUR_PROTOCOL_VERSION
  id: string
  replyTo?: string
  type: K
  payload: OutboundPayloads[K]
}

export const outboundEnvelopeSchema = z
  .object({
    protocol: z.literal(GUIDED_TOUR_PROTOCOL),
    v: z.literal(GUIDED_TOUR_PROTOCOL_VERSION),
    id: messageIdSchema,
    replyTo: replyToSchema.optional(),
    type: z.enum(Object.keys(outboundPayloadSchemas) as [OutboundType, ...OutboundType[]]),
    payload: z.unknown(),
  })
  .strict()

export const outboundMessageSchema = outboundEnvelopeSchema.superRefine((value, ctx) => {
  const result = outboundPayloadSchemas[value.type].safeParse(value.payload)
  if (!result.success) ctx.addIssue({ code: 'custom', message: 'Invalid outbound payload', path: ['payload'] })
})

let messageCounter = 0

function nextMessageId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID()
  messageCounter += 1
  return `om-${Date.now().toString(36)}-${messageCounter.toString(36)}`
}

export function buildOutboundMessage<K extends OutboundType>(
  type: K,
  payload: OutboundPayloads[K],
  replyTo?: string,
): OutboundMessage<K> {
  const message = {
    protocol: GUIDED_TOUR_PROTOCOL,
    v: GUIDED_TOUR_PROTOCOL_VERSION,
    id: nextMessageId(),
    ...(replyTo !== undefined ? { replyTo } : {}),
    type,
    payload,
  }
  if (!outboundMessageSchema.safeParse(message).success) {
    throw new Error(`[internal] Outbound guided tour message violates the protocol schema: ${type}`)
  }
  return message as OutboundMessage<K>
}

export function buildErrorMessage(code: ProtocolErrorCode, replyTo?: string): OutboundMessage<'tour.error'> {
  const payload: OutboundPayloads['tour.error'] = {
    code,
    message: PROTOCOL_ERROR_MESSAGES[code],
    ...(replyTo !== undefined ? { replyTo } : {}),
  }
  return buildOutboundMessage('tour.error', payload, replyTo)
}

export type InboundParseError = { code: 'unsupported' | 'invalid_payload'; replyTo?: string }

export type InboundParseResult =
  | { ok: true; message: InboundMessage }
  | { ok: false; error: InboundParseError | null }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isInboundType(type: string): type is InboundType {
  return Object.prototype.hasOwnProperty.call(inboundPayloadSchemas, type)
}

function extractReplyTo(data: Record<string, unknown>): string | undefined {
  const parsed = messageIdSchema.safeParse(data.id)
  return parsed.success ? parsed.data : undefined
}

function failure(code: InboundParseError['code'], replyTo: string | undefined): InboundParseResult {
  return { ok: false, error: replyTo !== undefined ? { code, replyTo } : { code } }
}

export function isProtocolMessage(data: unknown): data is Record<string, unknown> {
  return isRecord(data) && data.protocol === GUIDED_TOUR_PROTOCOL
}

export function parseInboundMessage(data: unknown): InboundParseResult {
  if (!isProtocolMessage(data)) return { ok: false, error: null }
  const replyTo = extractReplyTo(data)
  if (data.v !== GUIDED_TOUR_PROTOCOL_VERSION) return failure('unsupported', replyTo)
  const envelope = protocolEnvelopeSchema.safeParse(data)
  if (!envelope.success) return failure('invalid_payload', replyTo)
  const { id, type, payload } = envelope.data
  if (!isInboundType(type)) return failure('unsupported', id)
  const parsedPayload = inboundPayloadSchemas[type].safeParse(payload ?? {})
  if (!parsedPayload.success) return failure('invalid_payload', id)
  const message = {
    id,
    ...(envelope.data.replyTo !== undefined ? { replyTo: envelope.data.replyTo } : {}),
    type,
    payload: parsedPayload.data,
  } as InboundMessage
  return { ok: true, message }
}
