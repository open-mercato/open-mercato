import { getRedisKeyPrefix } from '@open-mercato/shared/lib/redis/keyPrefix'

export const requiredVercelWorkerBindings = ['QUEUE_STRATEGY', 'QUEUE_REDIS_URL', 'REDIS_KEY_PREFIX', 'AUTO_SPAWN_WORKERS', 'OM_AUTO_SPAWN_WORKERS'] as const

export function validateVercelWorkerBindings(env: Readonly<Record<string, string | undefined>>): void {
  if (env.QUEUE_STRATEGY !== 'async' || env.QUEUE_ROUTES?.trim()
    || (env.NEXT_PUBLIC_QUEUE_STRATEGY !== undefined && env.NEXT_PUBLIC_QUEUE_STRATEGY !== 'async')) {
    throw new Error('The Vercel worker requires the stock async queue strategy without custom routes.')
  }
  if (env.AUTO_SPAWN_WORKERS !== 'false' || env.OM_AUTO_SPAWN_WORKERS !== 'false') {
    throw new Error('Set AUTO_SPAWN_WORKERS and OM_AUTO_SPAWN_WORKERS to false for the Vercel worker.')
  }
  if (!getRedisKeyPrefix(env)) throw new Error('Set a dedicated REDIS_KEY_PREFIX for the Vercel worker.')
  try {
    const raw = env.QUEUE_REDIS_URL ?? ''
    const url = new URL(raw)
    const password = decodeURIComponent(url.password)
    decodeURIComponent(url.username)
    if (!raw.startsWith('rediss://') || /[\s\\]/.test(raw) || !url.hostname || !password
      || /^(?:\[sensitive\]|\[redacted\]|\*+)$/i.test(password) || url.hash
      || url.port === '0' || !/^\/?(?:0|[1-9]\d*)?$/.test(url.pathname)
      || !Number.isSafeInteger(Number(url.pathname.slice(1))) || url.searchParams.size > 1
      || [...url.searchParams].some(([name, value]) => name !== 'family' || !['0', '4', '6'].includes(value))) throw new Error()
  } catch {
    throw new Error('Provide an authenticated TLS QUEUE_REDIS_URL for the Vercel worker.')
  }
}
