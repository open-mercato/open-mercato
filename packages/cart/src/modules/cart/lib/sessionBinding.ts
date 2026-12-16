import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('cart')
const warnedCallers = new Set<string>()
const callerByContext = new WeakMap<object, string>()

/** §16a (D-R5-CA13): the first stack frame under `modules/<id>/` outside the cart module names the caller. */
export function resolveSessionBindingCaller(stack: string | undefined): string {
  for (const frame of (stack ?? '').split('\n').slice(1)) {
    const match = /[\\/]modules[\\/]([a-z0-9_]+)[\\/]/.exec(frame)
    if (match && match[1] !== 'cart') return match[1]
  }
  return 'unknown'
}

/**
 * Records the calling module from a stack taken synchronously at the `cartService` entry,
 * before any `await` drops the caller's frame; the command reads it back by its context.
 */
export function recordSessionBindingCaller(ctx: object, stack: string | undefined): void {
  callerByContext.set(ctx, resolveSessionBindingCaller(stack))
}

/** §16a (D-R5-CA13): logs `cart.session_binding.missing` once per command, caller module and process. */
export function warnMissingSessionBinding(commandId: string, cartId: string, ctx: object): void {
  const callerModule = callerByContext.get(ctx) ?? resolveSessionBindingCaller(new Error().stack)
  const key = `${commandId}:${callerModule}`
  if (warnedCallers.has(key)) return
  warnedCallers.add(key)
  logger.warn('cart.session_binding.missing', {
    event: 'cart.session_binding.missing',
    command: commandId,
    callerModule,
    cartId,
  })
}
