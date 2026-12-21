import { requireEnterpriseSearch, scrubSearchProviderError } from '@open-mercato/enterprise-search-kit'
import type { FullTextSearchDriver } from '@open-mercato/shared/lib/search/fulltext-provider'
import { createDriver } from './driver'
import type { Settings } from './settings'

const closers = new WeakMap<FullTextSearchDriver, () => Promise<void>>()

export async function createAwsOpenSearchDriver(settings: Settings): Promise<FullTextSearchDriver> {
  requireEnterpriseSearch()
  try {
    const { Client } = await import('@opensearch-project/opensearch')
    const auth = settings.auth === 'basic'
      ? { auth: { username: settings.username!, password: settings.password! } }
      : await (async () => {
        const { AwsSigv4Signer } = await import('@opensearch-project/opensearch/aws-v3')
        const { defaultProvider } = await import('@aws-sdk/credential-provider-node')
        return AwsSigv4Signer({
          region: settings.region,
          service: settings.mode === 'managed' ? 'es' : 'aoss',
          getCredentials: defaultProvider(),
        })
      })()
    const client = new Client({
      ...auth,
      node: settings.endpoint,
      ssl: { rejectUnauthorized: true },
      requestTimeout: settings.timeoutMs,
      maxRetries: 0,
    })
    const driver = createDriver(settings, async (request, requestTimeout) => {
      const response = await client.transport.request(request, { requestTimeout })
      return response.body
    })
    closers.set(driver, async () => { await client.close() })
    return driver
  } catch (error) {
    throw scrubSearchProviderError(error)
  }
}

export async function closeAwsOpenSearchDriver(driver: FullTextSearchDriver): Promise<void> {
  try {
    await closers.get(driver)?.()
  } catch (error) {
    throw scrubSearchProviderError(error)
  } finally {
    closers.delete(driver)
  }
}
