export type ResolvableContainer = {
  resolve<T = unknown>(name: string): T
}

export function tryResolve<T>(
  container: ResolvableContainer | null | undefined,
  name: string,
): T | null {
  if (!container || typeof container.resolve !== 'function') return null
  try {
    return container.resolve<T>(name)
  } catch {
    return null
  }
}
