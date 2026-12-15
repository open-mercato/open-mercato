import path from 'node:path'
import { createCacheService } from '@open-mercato/cache/service'
import { randomNamespace } from '@open-mercato/cache/testing/conformance'
import { defineRespProviderContainerSuite } from '@open-mercato/cache-redis-protocol/test-support/suite'
import { provider } from '../index'

defineRespProviderContainerSuite({
  label: 'redis:7.2 · standalone · ACL + TLS',
  provider,
  providerEntry: path.resolve(__dirname, '../index.ts'),
  packageName: '@open-mercato/cache-provider-redis',
  packageDirName: 'cache-provider-redis',
  engine: { image: 'redis:7.2', serverBinary: 'redis-server', tls: true },
  extraTests(context) {
    it('reports an unavailable shared cache when Redis rejects the connection', async () => {
      const { engine, resolve } = context()
      const registration = await resolve(randomNamespace('unavailable'), engine.appSettings({ password: 'invalid-test-password' }))
      const cache = createCacheService({ provider: registration })
      const unavailable = { code: 'unavailable', providerId: provider.id }
      try {
        await expect(cache.healthcheck!()).rejects.toMatchObject(unavailable)
        await expect(cache.set('probe', 'value')).rejects.toMatchObject(unavailable)
        await expect(cache.get('probe')).rejects.toMatchObject(unavailable)
      } finally {
        await cache.close?.()
      }
    })
  },
})
