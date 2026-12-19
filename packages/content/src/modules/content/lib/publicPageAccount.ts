import { getAuthFromCookies } from '@open-mercato/shared/lib/auth/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

export async function resolvePublicPageAccount(): Promise<boolean> {
  try {
    const auth = await getAuthFromCookies()
    return Boolean(auth?.sub && !auth.isApiKey)
  } catch (error: unknown) {
    getTelemetryRuntime()?.reportError(error, { module: 'content', code: 'content.public_page.auth_resolution_failed' })
    return false
  }
}
