import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

export type ResolvableContainer = {
  hasRegistration?: (name: string) => boolean
  resolve<T = unknown>(name: string): T
}

export function tryResolve<T>(
  container: ResolvableContainer | null | undefined,
  name: string,
): T | null {
  if (!container || typeof container.resolve !== 'function') return null
  try {
    if (container.hasRegistration?.(name) === false) return null
    return container.resolve<T>(name)
  } catch (error) {
    reportTelemetryError(error, { code: 'content.optional_dependency.resolve_failed' })
    return null
  }
}
