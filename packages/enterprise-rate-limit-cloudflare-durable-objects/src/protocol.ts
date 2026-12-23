import { z } from 'zod'

export const CF_RL_PROTOCOL_VERSION = '1'
export const CF_RL_MAX_BODY_BYTES = 4 * 1024
export const CF_RL_MAX_CLOCK_SKEW_MS = 30_000
export const CF_RL_MIN_SECRET_LENGTH = 32

export const CF_RL_HEADERS = {
  protocol: 'x-om-rl-protocol',
  namespace: 'x-om-rl-namespace',
  timestamp: 'x-om-rl-timestamp',
  signature: 'x-om-rl-signature',
} as const

export const normalizedLimitRpcSchema = z.object({
  points: z.number().int().min(0),
  durationSec: z.number().int().min(0),
  blockDurationSec: z.number().int().min(0),
}).strict()

const bucketKeySchema = z.string().min(1).max(256)

export const cfRateLimitOpRequestSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('consume'),
    bucketKey: bucketKeySchema,
    limit: normalizedLimitRpcSchema,
    weight: z.number().int().min(1).default(1),
  }).strict(),
  z.object({
    op: z.literal('get'),
    bucketKey: bucketKeySchema,
    limit: normalizedLimitRpcSchema,
  }).strict(),
  z.object({
    op: z.literal('delete'),
    bucketKey: bucketKeySchema,
  }).strict(),
  z.object({
    op: z.literal('penalty'),
    bucketKey: bucketKeySchema,
    limit: normalizedLimitRpcSchema,
    points: z.number().int().min(0),
  }).strict(),
  z.object({
    op: z.literal('reward'),
    bucketKey: bucketKeySchema,
    limit: normalizedLimitRpcSchema,
    points: z.number().int().min(0),
  }).strict(),
  z.object({
    op: z.literal('block'),
    bucketKey: bucketKeySchema,
    limit: normalizedLimitRpcSchema,
    durationSec: z.number().int().min(0),
  }).strict(),
])

export type CfRateLimitOpRequest = z.infer<typeof cfRateLimitOpRequestSchema>

export const cfRateLimitOpResponseSchema = z.object({
  found: z.boolean(),
  allowed: z.boolean().optional(),
  consumedPoints: z.number().int().optional(),
  remainingPoints: z.number().int().optional(),
  msBeforeNext: z.number().int().optional(),
}).strict()

export type CfRateLimitOpResponse = z.infer<typeof cfRateLimitOpResponseSchema>

export const cfRateLimitHealthResponseSchema = z.object({
  ok: z.literal(true),
  protocolVersion: z.literal(1),
  namespaceMatch: z.literal(true),
}).strict()

export type CfRateLimitHealthResponse = z.infer<typeof cfRateLimitHealthResponseSchema>

export function buildCanonicalSigningPayload(input: {
  protocolVersion: string
  timestampMs: string
  method: string
  pathWithQuery: string
  namespace: string
  bodySha256Hex: string
}): string {
  return [
    input.protocolVersion,
    input.timestampMs,
    input.method.toUpperCase(),
    input.pathWithQuery,
    input.namespace,
    input.bodySha256Hex,
  ].join('.')
}
