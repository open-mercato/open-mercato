import type { ResolveOptions } from 'awilix'

export type SoftResolver = {
  resolve: (name: string, options?: ResolveOptions) => unknown
}

function isUnregisteredResolutionError(error: unknown, name: string): boolean {
  if (!(error instanceof Error) || error.name !== 'AwilixResolutionError') return false
  const pathMatch = /Resolution path: (.+)$/.exec(error.message)
  if (!pathMatch) return error.message.startsWith(`Could not resolve '${name}'.`)
  return pathMatch[1].trim() === name
}

/**
 * Soft-resolves an optional peer service from a DI container.
 *
 * Returns `undefined` only when `name` itself is not registered. Errors thrown while
 * constructing a registered service (including a missing nested dependency) propagate,
 * so a broken peer is never mistaken for an absent one.
 */
export function tryResolve<T>(resolver: SoftResolver, name: string): T | undefined {
  try {
    const resolved = resolver.resolve(name, { allowUnregistered: true }) as T | null | undefined
    return resolved ?? undefined
  } catch (error) {
    if (isUnregisteredResolutionError(error, name)) return undefined
    throw error
  }
}
