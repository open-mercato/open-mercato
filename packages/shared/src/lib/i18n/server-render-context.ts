import { AsyncLocalStorage } from 'node:async_hooks'

export type TenantLocaleSelection = readonly string[] | null

export type SupportedLocalesRenderContext = {
  getTenantId: () => Promise<string | null>
  readTenantSelection: (
    tenantId: string,
    load: () => Promise<TenantLocaleSelection>,
  ) => Promise<TenantLocaleSelection>
}

// The registry may hold a resolver loaded in a different Next.js server layer.
// Use one async context for those copies while keeping state within the render.
const storageKey = Symbol.for('@open-mercato/shared/i18n/server-render-context')
const scope = globalThis as typeof globalThis & {
  [storageKey]?: AsyncLocalStorage<SupportedLocalesRenderContext>
}
const storage = scope[storageKey] ??= new AsyncLocalStorage<SupportedLocalesRenderContext>()

export function withSupportedLocalesRenderContext<T>(context: SupportedLocalesRenderContext, resolve: () => T): T {
  return storage.run(context, resolve)
}

export function getSupportedLocalesRenderContext(): SupportedLocalesRenderContext | undefined {
  return storage.getStore()
}
