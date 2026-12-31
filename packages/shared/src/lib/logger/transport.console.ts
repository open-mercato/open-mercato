import type { LogBindings, Logger } from './index'
import { isLevelEnabled, type LogLevel } from './level'
import { redactLogData, redactLogFields, redactLogString } from './redact'

function formatBindingValue(value: unknown): string {
  if (typeof value === 'string') return redactLogString(value)
  if (value instanceof Error) return redactLogString(value.message)
  if (typeof value === 'object' && value !== null) {
    try {
      return JSON.stringify(redactLogData(value)) ?? String(value)
    } catch {
      return redactLogString(String(value))
    }
  }
  return String(value)
}

export function formatBindings(bindings: LogBindings): string {
  const safeBindings = redactLogFields(bindings)
  return Object.entries(safeBindings)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${formatBindingValue(value)}`)
    .join(' ')
}

export function createConsoleLogger(namespace: string, bindings: LogBindings = {}): Logger {
  const emit = (level: LogLevel, msg: string, fields?: LogBindings): void => {
    if (!isLevelEnabled(level)) return
    const safeMerged = redactLogFields({ ...bindings, ...fields })
    const { err, ...rest } = safeMerged
    const safeMsg = redactLogString(msg)
    const suffix = formatBindings(rest)
    const line = suffix ? `[${namespace}] ${safeMsg} ${suffix}` : `[${namespace}] ${safeMsg}`
    if (err instanceof Error) console[level](line, err.stack ?? err.message)
    else if (err !== undefined) console[level](line, err)
    else console[level](line)
  }
  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
    child: (childBindings) => createConsoleLogger(namespace, { ...bindings, ...childBindings }),
  }
}
