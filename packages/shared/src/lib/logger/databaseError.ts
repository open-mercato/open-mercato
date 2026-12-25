type DatabaseError = Error & {
  code: string
  severity: string
  table?: unknown
  column?: unknown
  constraint?: unknown
}

function isDatabaseError(error: Error): error is DatabaseError {
  const { code, severity } = error as Partial<DatabaseError>
  return typeof code === 'string' && typeof severity === 'string'
}

function errorChain(error: Error): Error[] {
  const chain: Error[] = []
  let current: unknown = error
  while (current instanceof Error && !chain.includes(current)) {
    chain.push(current)
    current = current.cause
  }
  return chain
}

/**
 * PostgreSQL repeats the values of a refused row in the message and detail of its error, and an
 * ORM copies them into its own message and stack. Returns a copy of such an error that is safe to
 * log: what failed and where, without the values. Anything else is returned as it is.
 */
export function withoutRowValues(value: unknown): unknown {
  if (!(value instanceof Error)) return value
  const chain = errorChain(value)
  const database = chain.find(isDatabaseError)
  if (!database) return value

  const message = `PostgreSQL error of type '${value.name}' occurred (code: ${database.code})`
  const originalStack = chain.reduce(
    (stack, { message: text }) => (text ? stack.split(text).join('') : stack),
    value.stack ?? '',
  )
  const frames = originalStack.split('\n').filter((line) => /^\s+at .+$/.test(line))
  const { code, table, column, constraint } = database
  const safeError = Object.assign(new Error(message), { code, table, column, constraint })
  safeError.name = value.name
  safeError.stack = [`${value.name}: ${message}`, ...frames].join('\n')
  return safeError
}
