export const LOG_REDACT_CENSOR = '[Redacted]'

const MAX_REDACT_DEPTH = 16

/**
 * Safe counter / non-secret keys that contain the substring `token` or `key`
 * (LLM token counters, idempotency/cache/sort keys, public keys, key metadata)
 * and should remain readable in operational logs.
 */
const SAFE_KEY_RE = /^(?:(?:input|output|total|max|prompt|completion|cached|reasoning|billable|used|remaining)[-_]?tokens?|tokens?[-_]?(?:count|used|limit|budget|per[-_]?second|in|out|total)|idempotency[-_]?key|cache[-_]?key|sort[-_]?key|partition[-_]?key|routing[-_]?key|primary[-_]?key|foreign[-_]?key|public[-_]?key|(?:api[-_]?)?key[-_]?(?:id|prefix|scope|version|type|name|hash)|dek[-_]?(?:id|version|source)|translation[-_]?key|label[-_]?key|entity[-_]?key|locale[-_]?key)$/i

/**
 * Case-insensitive key matcher for secrets, credentials, passwords, tokens,
 * private/signing/encryption keys, and auth headers at any nesting depth.
 * Avoids matching benign operational words like `passed`, `bypass`, `passport`.
 */
const SECRET_KEY_RE = /(?:password|passwd|passphrase|(?:^|[-_])pass(?:$|[-_])|(?:^|[-_])pwd(?:$|[-_])|secret|api[-_]?key|access[-_]?key|private[-_]?key|signing[-_]?key|encryption[-_]?key|master[-_]?key|(?:^|[-_])(?:dek|kek)(?:$|[-_])|authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|credential|bearer|x[-_]?api[-_]?key|x[-_]?auth[-_]?token|x[-_]?sudo[-_]?token|session[-_]?id|csrf|webhook[-_]?secret|(?:access|refresh|id|auth|session|reset|verify|verification|invite|invitation|recovery|sudo|oauth|pat|personal|bot|service|jwt|csrf|bearer|api|client|user|operator|login)[-_]?token|^token$)/i

const INLINE_SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replace: (...args: string[]) => string }> = [
  // PEM private keys
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => LOG_REDACT_CENSOR,
  },
  // URLs with embedded credentials (e.g. redis://:pass@host, postgres://user:pass@host, https://user:pass@host)
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]*):([^/\s@]+)@/gi,
    replace: (_match, scheme: string, user: string) => `${scheme}${user ? `${user}:` : ':'}${LOG_REDACT_CENSOR}@`,
  },
  // Authorization header values (Bearer / Basic / ApiKey / Token)
  {
    pattern: /\b(Bearer|Basic|ApiKey|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: (_match, scheme: string) => `${scheme} ${LOG_REDACT_CENSOR}`,
  },
  // Known token prefixes (Open Mercato, Stripe, GitHub, Slack, AWS)
  {
    pattern: /\b(?:omk_[0-9a-f]{8}\.[0-9a-f]{24,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/=_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
    replace: () => LOG_REDACT_CENSOR,
  },
  // JWTs (header.payload.signature)
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => LOG_REDACT_CENSOR,
  },
  // Key-value secret pairs inside unstructured text or JSON strings
  // (e.g. `password=foo`, `token: bar`, `"access_token": "secret"`)
  {
    pattern: /(["']?)\b(password|passwd|passphrase|api_key|apiKey|access_token|accessToken|refresh_token|refreshToken|client_secret|clientSecret|webhook_secret|webhookSecret|authorization)\1\s*([=:])\s*(?:"([^"]*)"|'([^']*)'|([^\s,;}\]]+))/gi,
    replace: (_match, quote: string, key: string, sep: string) =>
      quote ? `${quote}${key}${quote}${sep}"${LOG_REDACT_CENSOR}"` : `${key}${sep}${LOG_REDACT_CENSOR}`,
  },
]

export function isSensitiveLogKey(key: string): boolean {
  const trimmed = key.trim()
  if (!trimmed) return false
  if (SAFE_KEY_RE.test(trimmed)) return false
  return SECRET_KEY_RE.test(trimmed)
}

export function redactLogString(text: string): string {
  let result = text
  for (const { pattern, replace } of INLINE_SECRET_PATTERNS) {
    result = result.replace(pattern, replace)
  }
  return result
}

function redactError(err: Error, seen: WeakSet<object>, depth: number): Error {
  const redactedMessage = redactLogString(err.message)
  const clone = new Error(redactedMessage)
  clone.name = err.name
  if (typeof err.stack === 'string') {
    clone.stack = redactLogString(err.stack)
  }
  const errWithExtras = err as Error & Record<string, unknown>
  const cloneWithExtras = clone as Error & Record<string, unknown>
  if ('cause' in errWithExtras && errWithExtras.cause !== undefined) {
    cloneWithExtras.cause = redactLogValue(errWithExtras.cause, seen, depth + 1)
  }
  if (Array.isArray(errWithExtras.errors)) {
    cloneWithExtras.errors = redactLogValue(errWithExtras.errors, seen, depth + 1)
  }
  for (const key of Object.keys(errWithExtras)) {
    if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause' || key === 'errors') continue
    if (isSensitiveLogKey(key)) {
      cloneWithExtras[key] = LOG_REDACT_CENSOR
    } else {
      cloneWithExtras[key] = redactLogValue(errWithExtras[key], seen, depth + 1)
    }
  }
  return clone
}

function redactLogValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactLogString(value)
  if (typeof value !== 'object') return value
  if (depth >= MAX_REDACT_DEPTH) return '[MaxDepth]'
  if (value instanceof Date || value instanceof RegExp) return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)

  try {
    if (value instanceof Error) {
      return redactError(value, seen, depth)
    }

    if (Array.isArray(value)) {
      return value.map((item) => redactLogValue(item, seen, depth + 1))
    }

    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveLogKey(key)) {
        out[key] = LOG_REDACT_CENSOR
      } else {
        out[key] = redactLogValue(entry, seen, depth + 1)
      }
    }
    return out
  } finally {
    seen.delete(value)
  }
}

export function redactLogData<T>(value: T): T {
  return redactLogValue(value, new WeakSet<object>(), 0) as T
}

export function redactLogFields(fields: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!fields) return {}
  return redactLogData(fields)
}
