import { getRedisKeyPrefix } from '@open-mercato/shared/lib/redis/keyPrefix'

/**
 * BullMQ key prefix derived from `REDIS_KEY_PREFIX`: `${prefix}:bull`, or
 * `undefined` when unset so BullMQ keeps its own `bull` default and the options
 * passed to it stay identical to a deployment without the variable.
 */
export function getBullMQPrefix(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const prefix = getRedisKeyPrefix(env)
  return prefix ? `${prefix}:bull` : undefined
}

/**
 * The one builder every BullMQ `Queue`/`Worker`/`QueueEvents` construction goes
 * through. Adds `prefix` only when `REDIS_KEY_PREFIX` is set; otherwise returns
 * `base` unchanged. Guarded by `packages/core/src/__tests__/redis-key-prefix-gate.test.ts`.
 */
export function bullMQOptions<Options extends object>(
  base: Options,
  env: NodeJS.ProcessEnv = process.env,
): Options & { prefix?: string } {
  const prefix = getBullMQPrefix(env)
  return prefix ? { ...base, prefix } : base
}
