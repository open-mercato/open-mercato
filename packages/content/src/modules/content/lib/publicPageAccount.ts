import { getAuthFromCookies } from '@open-mercato/shared/lib/auth/server'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

export async function resolvePublicPageAccount(container: AppContainer | null): Promise<boolean> {
  try {
    const auth = await getAuthFromCookies(container ?? undefined)
    return Boolean(auth?.sub && !auth.isApiKey)
  } catch (error: unknown) {
    getTelemetryRuntime()?.reportError(error, { module: 'content', code: 'content.public_page.auth_resolution_failed' })
    return false
  }
}
