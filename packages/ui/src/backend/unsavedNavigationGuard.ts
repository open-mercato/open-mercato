export type PopStateGuard = (event: PopStateEvent) => boolean

const guards = new Set<PopStateGuard>()
let installed = false

function dispatchPopStateGuards(event: PopStateEvent) {
  if (guards.size === 0) return
  for (const guard of Array.from(guards)) {
    if (guard(event)) {
      event.stopImmediatePropagation()
      return
    }
  }
}

/**
 * Installs a single `window` `popstate` dispatcher before framework routers mount
 * their own `popstate` listeners. Per the WHATWG DOM standard, Chromium invokes
 * `AT_TARGET` listeners on `window` in registration order regardless of `capture`,
 * so registering early guarantees dirty-form guards run ahead of Next.js AppRouter.
 */
export function installPopStateGuardDispatcher(): void {
  if (installed || typeof window === 'undefined') return
  installed = true
  window.addEventListener('popstate', dispatchPopStateGuards, true)
}

export function registerPopStateGuard(guard: PopStateGuard): () => void {
  installPopStateGuardDispatcher()
  guards.add(guard)
  return () => {
    guards.delete(guard)
  }
}

export function resetPopStateGuardDispatcherForTests(): void {
  if (installed && typeof window !== 'undefined') {
    window.removeEventListener('popstate', dispatchPopStateGuards, true)
  }
  installed = false
  guards.clear()
}
