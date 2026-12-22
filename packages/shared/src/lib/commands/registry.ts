import type { ZodTypeAny } from 'zod'
import type { CommandHandler } from './types'
import { createLogger } from '../logger'
import { resolveRenamedCommandId } from '../modules/renamed-modules'

const logger = createLogger('shared').child({ component: 'commands' })

const DUPLICATE_LOADER_WARNING = 'Command loader registered more than once; keeping the first registration'

export type CommandLoader = {
  id?: string | null
  moduleId: string
  key?: string | null
  load: () => Promise<unknown>
}

class CommandRegistry {
  private handlers = new Map<string, CommandHandler>()
  private loadersById = new Map<string, CommandLoader>()
  private fallbackLoadersByModule = new Map<string, Map<string, CommandLoader>>()
  private loadedLoaderKeys = new Set<string>()
  private loadingLoaderKeys = new Map<string, Promise<void>>()
  private staleLoaderKeys = new Set<string>()
  private didWarnAboutDevelopmentReregistration = false
  private didWarnAboutDevelopmentLoaderReregistration = false
  private warnedDuplicateIds = new Set<string>()

  /**
   * Outside development a repeated id keeps the first registration. The generator rejects
   * two command files declaring the same id, so a repeat here is the same file evaluated
   * again: CLI and worker processes bundle each generated registry separately, and a
   * command file imported from `di.ts`, `cli.ts` or `setup.ts` lands in more than one
   * bundle (#8634). Throwing would stop the process at bootstrap or fail the first
   * command resolution of the module.
   */
  register(handler: CommandHandler) {
    if (!handler?.id) throw new Error('Command handler must define an id')
    if (this.handlers.has(handler.id)) {
      if (process.env.NODE_ENV === 'development') {
        if (!this.didWarnAboutDevelopmentReregistration) {
          logger.debug('Commands re-registered (this may occur during HMR)')
          this.didWarnAboutDevelopmentReregistration = true
        }
        this.handlers.set(handler.id, handler)
        return
      }
      this.warnDuplicateOnce(
        `command:${handler.id}`,
        'Command registered more than once; keeping the first registration. Move code shared with di.ts, cli.ts or setup.ts out of commands/ into lib/ (#8634)',
        { commandId: handler.id },
      )
      return
    }
    this.handlers.set(handler.id, handler)
  }

  registerLoaders(loaders: CommandLoader[]) {
    for (const loader of loaders) {
      if (!loader?.moduleId) throw new Error('Command loader must define a moduleId')
      if (typeof loader.load !== 'function') throw new Error('Command loader must define a load function')

      if (loader.id) {
        if (this.loadersById.has(loader.id) && process.env.NODE_ENV !== 'development') {
          this.warnDuplicateOnce(`loader:${loader.id}`, DUPLICATE_LOADER_WARNING, { commandId: loader.id })
          continue
        }
        if (this.loadersById.has(loader.id) && process.env.NODE_ENV === 'development' && !this.didWarnAboutDevelopmentLoaderReregistration) {
          logger.debug('Command loaders re-registered (this may occur during HMR)')
          this.didWarnAboutDevelopmentLoaderReregistration = true
        }
        if (this.loadersById.has(loader.id)) this.markLoaderStale(loader.key ?? loader.id)
        this.loadersById.set(loader.id, loader)
        continue
      }

      const key = loader.key ?? `${loader.moduleId}:fallback:${this.fallbackLoadersByModule.get(loader.moduleId)?.size ?? 0}`
      const existing = this.fallbackLoadersByModule.get(loader.moduleId) ?? new Map<string, CommandLoader>()
      if (existing.has(key) && process.env.NODE_ENV !== 'development') {
        this.warnDuplicateOnce(`fallback:${key}`, DUPLICATE_LOADER_WARNING, { loaderKey: key })
        continue
      }
      if (existing.has(key) && process.env.NODE_ENV === 'development' && !this.didWarnAboutDevelopmentLoaderReregistration) {
        logger.debug('Command loaders re-registered (this may occur during HMR)')
        this.didWarnAboutDevelopmentLoaderReregistration = true
      }
      if (existing.has(key)) this.markLoaderStale(key)
      existing.set(key, loader)
      this.fallbackLoadersByModule.set(loader.moduleId, existing)
    }
  }

  unregister(id: string) {
    this.handlers.delete(id)
  }

  get<TInput = unknown, TResult = unknown>(id: string): CommandHandler<TInput, TResult> | null {
    const handler = this.handlers.get(id) ?? this.handlers.get(resolveRenamedCommandId(id))
    return (handler as CommandHandler<TInput, TResult> | undefined) ?? null
  }

  has(id: string): boolean {
    const renamedId = resolveRenamedCommandId(id)
    return this.handlers.has(id) || this.loadersById.has(id) || this.handlers.has(renamedId) || this.loadersById.has(renamedId)
  }

  /**
   * Returns the `outputSchema` declared by an already-registered handler, or
   * `null` when the handler declares none. Sync over registered handlers only:
   * it never triggers lazy loaders, so a handler that is known but not yet
   * loaded also yields `null` — call `load(id)` first when that matters.
   */
  outputSchemaOf(id: string): ZodTypeAny | null {
    return this.get(id)?.outputSchema ?? null
  }

  /**
   * List all known command IDs, including exact lazy loaders that have not
   * been imported yet.
   */
  list(): string[] {
    return Array.from(new Set([...this.handlers.keys(), ...this.loadersById.keys()]))
  }

  /**
   * Returns the registered handler, importing it through its lazy loader when needed. In
   * development a loader re-registered by HMR is marked stale and runs again before the
   * cached handler is returned, so an edited command module replaces its handler; a module
   * the bundler serves from cache leaves the previous handler in place (#12447).
   */
  async load(requestedCommandId: string): Promise<CommandHandler | null> {
    const commandId = this.handlers.has(requestedCommandId) || this.loadersById.has(requestedCommandId)
      ? requestedCommandId
      : resolveRenamedCommandId(requestedCommandId)
    const moduleId = commandId.split('.')[0]
    const exact = this.loadersById.get(commandId)
    const existing = this.get(commandId) ?? this.get(requestedCommandId)
    if (existing && !this.hasStaleLoaders(moduleId, exact ? exact.key ?? commandId : null)) return existing

    if (exact) {
      await this.loadOnce(exact.key ?? commandId, exact)
      const loaded = this.get(commandId)
      if (loaded) {
        await this.loadModuleFallbacks(moduleId)
        return loaded
      }
    }

    await this.loadModuleFallbacks(moduleId)

    return this.get(commandId)
  }

  listLoaders(): string[] {
    return [
      ...Array.from(this.loadersById.keys()),
      ...Array.from(this.fallbackLoadersByModule.values()).flatMap((loaders) => Array.from(loaders.keys())),
    ]
  }

  clear() {
    this.handlers.clear()
    this.loadersById.clear()
    this.fallbackLoadersByModule.clear()
    this.loadedLoaderKeys.clear()
    this.loadingLoaderKeys.clear()
    this.staleLoaderKeys.clear()
    this.didWarnAboutDevelopmentReregistration = false
    this.didWarnAboutDevelopmentLoaderReregistration = false
    this.warnedDuplicateIds.clear()
  }

  private warnDuplicateOnce(warningKey: string, message: string, fields: Record<string, string>) {
    if (this.warnedDuplicateIds.has(warningKey)) return
    this.warnedDuplicateIds.add(warningKey)
    logger.warn(message, fields)
  }

  private markLoaderStale(key: string) {
    if (!this.loadedLoaderKeys.delete(key)) return
    this.staleLoaderKeys.add(key)
  }

  private hasStaleLoaders(moduleId: string, exactKey: string | null): boolean {
    if (this.staleLoaderKeys.size === 0) return false
    if (exactKey && this.staleLoaderKeys.has(exactKey)) return true
    const fallbacks = this.fallbackLoadersByModule.get(moduleId)
    if (!fallbacks) return false
    for (const key of fallbacks.keys()) {
      if (this.staleLoaderKeys.has(key)) return true
    }
    return false
  }

  private async loadOnce(key: string, loader: CommandLoader): Promise<void> {
    if (this.loadedLoaderKeys.has(key)) return
    const pending = this.loadingLoaderKeys.get(key)
    if (pending) return pending

    const promise = Promise.resolve()
      .then(() => loader.load())
      .then(() => {
        this.loadedLoaderKeys.add(key)
        this.staleLoaderKeys.delete(key)
      })
      .finally(() => {
        this.loadingLoaderKeys.delete(key)
      })

    this.loadingLoaderKeys.set(key, promise)
    return promise
  }

  private async loadModuleFallbacks(moduleId: string): Promise<void> {
    const fallbacks = Array.from(this.fallbackLoadersByModule.get(moduleId)?.entries() ?? [])
    for (const [key, loader] of fallbacks) {
      await this.loadOnce(key, loader)
    }
  }
}

export const commandRegistry = new CommandRegistry()

export function registerCommand(handler: CommandHandler) {
  commandRegistry.register(handler)
}

export function unregisterCommand(id: string) {
  commandRegistry.unregister(id)
}

export function registerCommandLoaders(loaders: CommandLoader[]) {
  commandRegistry.registerLoaders(loaders)
}
