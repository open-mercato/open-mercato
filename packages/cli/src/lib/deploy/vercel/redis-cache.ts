import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'

export const REDIS_CACHE_PROVIDER_ID = 'open-mercato/redis'

const redisSettings = z.object({
  host: z.string(), port: z.number(), db: z.number(),
  username: z.string().optional(), password: z.string(),
  tls: z.object({ rejectUnauthorized: z.literal(true) }),
})

export async function checkPreviewRedisCache(appDir: string) {
  const url = URL.parse(process.env.REDIS_URL ?? '')
  if (!url || url.protocol !== 'rediss:' || !url.hostname || !url.password || url.search || url.hash
    || !/^(?:\/(?:0|[1-9]\d{0,2})?)?$/.test(url.pathname)) {
    throw new Error('Use an authenticated TLS Redis URL for the Preview cache.')
  }
  const require = createRequire(join(appDir, 'package.json'))
  const fromApp = (name: string) => pathToFileURL(require.resolve(name)).href
  const loader: typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader') = await import(fromApp('@open-mercato/shared/lib/bootstrap/dynamicLoader'))
  const providers: typeof import('@open-mercato/cache/provider') = await import(fromApp('@open-mercato/cache/provider'))
  const { createCacheService }: typeof import('@open-mercato/cache') = await import(fromApp('@open-mercato/cache'))
  await loader.loadCacheProviderManifestFromAppRoot(appDir)
  const selected = await providers.prepareCacheProviderSelection()
  if (selected?.id !== REDIS_CACHE_PROVIDER_ID || selected.placement !== 'shared' || selected.namespace !== process.env.CACHE_PROVIDER_NAMESPACE) {
    throw new Error('Expected the standalone app to select its registered shared Preview Redis cache.')
  }
  const settings = redisSettings.safeParse(selected.config)
  if (!settings.success || settings.data.host !== url.hostname || settings.data.port !== Number(url.port || 6379)
    || settings.data.db !== Number(url.pathname.slice(1)) || (settings.data.username ?? '') !== decodeURIComponent(url.username)
    || settings.data.password !== decodeURIComponent(url.password)) {
    throw new Error('The standalone cache registration must use the dedicated TLS Redis URL.')
  }
  const cache = createCacheService()
  try {
    if (!cache.healthcheck) throw new Error('The selected Redis cache provider has no healthcheck.')
    await cache.healthcheck()
  } finally {
    await cache.close?.()
  }
}
