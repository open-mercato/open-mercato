/**
 * Pure URL-template interpolation and traversal guard for workflow `CALL_API`
 * endpoints (issue #13908).
 *
 * Keeps interpolated runtime values confined to their authored URL position:
 * - Only a leading `{{env.APP_URL}}` token (no transforms) followed by `/` may
 *   supply the origin prefix. Endpoints consisting solely of a placeholder or
 *   interpolating the authority/route prefix are refused.
 * - Path-position placeholders are checked for dot segments (`.` / `..`),
 *   path separators (`/` / `\`), query/fragment delimiters (`?` / `#`),
 *   control characters (both raw and iteratively percent-decoded), and empty
 *   segments, then percent-encoded with `encodeURIComponent`.
 * - Query and fragment placeholders are percent-encoded with
 *   `encodeURIComponent` so values cannot inject extra parameters or fragments.
 * - After WHATWG `URL` normalization, the resolved pathname must stay under
 *   `APP_URL`'s `/api/` prefix and preserve the authored fixed route prefix.
 */

import { parseInterpolationToken } from './interpolation-pipeline'

export type CallApiEndpointTokenResolver = (rawToken: string) => {
  resolved: boolean
  value?: unknown
}

export type CallApiEndpointResolution =
  | { ok: true; url: URL }
  | { ok: false; code: 'appUrlNotHttp'; appUrl: string }
  | { ok: false; code: 'endpointCredentials' }
  | { ok: false; code: 'originMismatch'; endpointOrigin: string; appUrlOrigin: string }
  | { ok: false; code: 'invalidUrl'; endpoint: string }
  | { ok: false; code: 'apiPathOnly'; endpoint: string }
  | { ok: false; code: 'endpointMustDeclareStaticPath' }
  | { ok: false; code: 'unsafeInterpolatedSegment' }
  | { ok: false; code: 'pathPrefixMismatch' }

type TemplatePart =
  | { kind: 'literal'; text: string }
  | { kind: 'placeholder'; rawMatch: string; token: string }

const TEMPLATE_TOKEN_PATTERN = /\{\{([^}]+)\}\}/g
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/
const MAX_DECODE_PASSES = 5

function tokenizeEndpointTemplate(template: string): TemplatePart[] {
  const parts: TemplatePart[] = []
  let lastIndex = 0
  TEMPLATE_TOKEN_PATTERN.lastIndex = 0

  let match: RegExpExecArray | null
  while ((match = TEMPLATE_TOKEN_PATTERN.exec(template)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ kind: 'literal', text: template.slice(lastIndex, match.index) })
    }
    parts.push({ kind: 'placeholder', rawMatch: match[0], token: match[1] })
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < template.length) {
    parts.push({ kind: 'literal', text: template.slice(lastIndex) })
  }

  return parts
}

function isLeadingEnvAppUrlToken(
  part: TemplatePart | undefined,
): part is Extract<TemplatePart, { kind: 'placeholder' }> {
  if (!part || part.kind !== 'placeholder') return false
  const parsed = parseInterpolationToken(part.token)
  return parsed.ok && parsed.path === 'env.APP_URL' && parsed.transforms.length === 0
}

function decodeIteratively(value: string): { forms: string[]; stabilized: boolean } {
  const forms = [value]
  let current = value
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    let decoded: string
    try {
      decoded = decodeURIComponent(current)
    } catch {
      decoded = current.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      )
    }
    if (decoded === current) {
      return { forms, stabilized: true }
    }
    forms.push(decoded)
    current = decoded
  }
  return { forms, stabilized: false }
}

function isDotSegment(segment: string): boolean {
  const { forms, stabilized } = decodeIteratively(segment)
  if (!stabilized) return true
  return forms.some((form) => form === '.' || form === '..')
}

function isUnsafePathPlaceholderValue(rawValue: string): boolean {
  const { forms, stabilized } = decodeIteratively(rawValue)
  if (!stabilized) return true
  for (const form of forms) {
    if (CONTROL_CHAR_PATTERN.test(form)) return true
    if (form === '.' || form === '..') return true
    if (
      form.includes('/') ||
      form.includes('\\') ||
      form.includes('?') ||
      form.includes('#')
    ) {
      return true
    }
  }
  return false
}

function splitUrlSections(parts: TemplatePart[]): {
  pathParts: TemplatePart[]
  queryParts: TemplatePart[]
  fragmentParts: TemplatePart[]
  hasQuery: boolean
  hasFragment: boolean
} {
  const pathParts: TemplatePart[] = []
  const queryParts: TemplatePart[] = []
  const fragmentParts: TemplatePart[] = []
  let hasQuery = false
  let hasFragment = false
  let section: 'path' | 'query' | 'fragment' = 'path'

  for (const part of parts) {
    if (part.kind === 'placeholder') {
      if (section === 'path') pathParts.push(part)
      else if (section === 'query') queryParts.push(part)
      else fragmentParts.push(part)
      continue
    }

    let text = part.text
    if (section === 'path') {
      const queryIndex = text.indexOf('?')
      const hashIndex = text.indexOf('#')
      if (queryIndex !== -1 && (hashIndex === -1 || queryIndex < hashIndex)) {
        if (queryIndex > 0) pathParts.push({ kind: 'literal', text: text.slice(0, queryIndex) })
        section = 'query'
        hasQuery = true
        text = text.slice(queryIndex + 1)
      } else if (hashIndex !== -1) {
        if (hashIndex > 0) pathParts.push({ kind: 'literal', text: text.slice(0, hashIndex) })
        section = 'fragment'
        hasFragment = true
        text = text.slice(hashIndex + 1)
      } else {
        if (text.length > 0) pathParts.push({ kind: 'literal', text })
        continue
      }
    }

    if (section === 'query') {
      const hashIndex = text.indexOf('#')
      if (hashIndex !== -1) {
        if (hashIndex > 0) queryParts.push({ kind: 'literal', text: text.slice(0, hashIndex) })
        section = 'fragment'
        hasFragment = true
        text = text.slice(hashIndex + 1)
      } else {
        if (text.length > 0) queryParts.push({ kind: 'literal', text })
        continue
      }
    }

    if (section === 'fragment' && text.length > 0) {
      fragmentParts.push({ kind: 'literal', text })
    }
  }

  return { pathParts, queryParts, fragmentParts, hasQuery, hasFragment }
}

function splitPathPartsIntoSegments(pathParts: TemplatePart[]): TemplatePart[][] {
  const segments: TemplatePart[][] = [[]]
  for (const part of pathParts) {
    if (part.kind === 'placeholder') {
      segments[segments.length - 1].push(part)
      continue
    }
    const chunks = part.text.split('/')
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      if (chunkIndex > 0) segments.push([])
      if (chunks[chunkIndex].length > 0) {
        segments[segments.length - 1].push({ kind: 'literal', text: chunks[chunkIndex] })
      }
    }
  }
  return segments
}

function safeEncodeURIComponent(value: string): string | null {
  try {
    return encodeURIComponent(value)
  } catch {
    return null
  }
}

function interpolateEncodedParts(
  parts: TemplatePart[],
  resolveToken: CallApiEndpointTokenResolver,
): string | null {
  let out = ''
  for (const part of parts) {
    if (part.kind === 'literal') {
      out += part.text
      continue
    }
    const outcome = resolveToken(part.token)
    const encoded = safeEncodeURIComponent(
      outcome.resolved ? String(outcome.value) : part.rawMatch,
    )
    if (encoded === null) return null
    out += encoded
  }
  return out
}

function parseAppUrl(appUrl: string): { ok: true; appUrlObj: URL; basePath: string; apiPathPrefix: string } | { ok: false; code: 'appUrlNotHttp'; appUrl: string } {
  let appUrlObj: URL
  try {
    appUrlObj = new URL(appUrl)
  } catch {
    return { ok: false, code: 'appUrlNotHttp', appUrl }
  }
  if (appUrlObj.protocol !== 'http:' && appUrlObj.protocol !== 'https:') {
    return { ok: false, code: 'appUrlNotHttp', appUrl }
  }
  const basePath = appUrlObj.pathname.replace(/\/+$/, '')
  const apiPathPrefix = `${basePath}/api/`
  return { ok: true, appUrlObj, basePath, apiPathPrefix }
}

/**
 * Validate a concrete (already resolved) CALL_API endpoint URL against APP_URL's
 * origin and `/api/` prefix. Used for static endpoints and redirect targets.
 */
export function resolveConcreteCallApiUrl(endpoint: string, appUrl: string): CallApiEndpointResolution {
  const parsedAppUrl = parseAppUrl(appUrl)
  if (!parsedAppUrl.ok) return parsedAppUrl
  const { appUrlObj, apiPathPrefix } = parsedAppUrl

  let target: URL
  try {
    target = endpoint.startsWith('/')
      ? new URL(`${appUrl.replace(/\/+$/, '')}${endpoint}`)
      : new URL(endpoint)
  } catch {
    return { ok: false, code: 'invalidUrl', endpoint }
  }

  target.pathname = target.pathname.replace(/\/{2,}/g, '/')

  if (target.username || target.password) {
    return { ok: false, code: 'endpointCredentials' }
  }

  if (target.origin !== appUrlObj.origin) {
    return {
      ok: false,
      code: 'originMismatch',
      endpointOrigin: target.origin,
      appUrlOrigin: appUrlObj.origin,
    }
  }

  if (!target.pathname.startsWith(apiPathPrefix)) {
    return { ok: false, code: 'apiPathOnly', endpoint }
  }

  return { ok: true, url: target }
}

/**
 * Interpolate and validate a CALL_API endpoint template safely.
 */
export function resolveTemplatedCallApiUrl(
  endpointTemplate: string,
  appUrl: string,
  resolveToken: CallApiEndpointTokenResolver,
): CallApiEndpointResolution {
  const parsedAppUrl = parseAppUrl(appUrl)
  if (!parsedAppUrl.ok) return parsedAppUrl
  const { appUrlObj, basePath, apiPathPrefix } = parsedAppUrl

  const parts = tokenizeEndpointTemplate(endpointTemplate)
  const hasPlaceholders = parts.some((part) => part.kind === 'placeholder')

  if (!hasPlaceholders) {
    return resolveConcreteCallApiUrl(endpointTemplate, appUrl)
  }

  let remainingParts: TemplatePart[]
  let usesAppUrlBasePath = true

  if (isLeadingEnvAppUrlToken(parts[0])) {
    const nextPart = parts[1]
    if (!nextPart || nextPart.kind !== 'literal' || !nextPart.text.startsWith('/')) {
      return { ok: false, code: 'endpointMustDeclareStaticPath' }
    }
    if (nextPart.text.startsWith('//')) {
      return { ok: false, code: 'apiPathOnly', endpoint: endpointTemplate }
    }
    // Resolve the leading {{env.APP_URL}} token so strict-mode / allowlist semantics still execute.
    resolveToken(parts[0].token)
    remainingParts = parts.slice(1)
    usesAppUrlBasePath = true
  } else if (parts[0]?.kind === 'literal') {
    const firstText = parts[0].text
    if (firstText.startsWith('//')) {
      return { ok: false, code: 'apiPathOnly', endpoint: endpointTemplate }
    }
    if (firstText.startsWith('/')) {
      remainingParts = parts
      usesAppUrlBasePath = true
    } else if (/^https?:\/\//i.test(firstText)) {
      const schemeEnd = firstText.indexOf('://') + 3
      const pathStart = firstText.indexOf('/', schemeEnd)
      if (pathStart === -1) {
        return { ok: false, code: 'endpointMustDeclareStaticPath' }
      }
      const originText = firstText.slice(0, pathStart)
      const restText = firstText.slice(pathStart)
      if (originText.includes('\\') || originText.includes('?') || originText.includes('#')) {
        return { ok: false, code: 'invalidUrl', endpoint: endpointTemplate }
      }
      let originUrl: URL
      try {
        originUrl = new URL(originText)
      } catch {
        return { ok: false, code: 'invalidUrl', endpoint: endpointTemplate }
      }
      if (originUrl.pathname !== '/' || originUrl.search !== '' || originUrl.hash !== '') {
        return { ok: false, code: 'invalidUrl', endpoint: endpointTemplate }
      }
      if (originUrl.username || originUrl.password) {
        return { ok: false, code: 'endpointCredentials' }
      }
      if (originUrl.origin !== appUrlObj.origin) {
        return {
          ok: false,
          code: 'originMismatch',
          endpointOrigin: originUrl.origin,
          appUrlOrigin: appUrlObj.origin,
        }
      }
      remainingParts = [{ kind: 'literal', text: restText }, ...parts.slice(1)]
      usesAppUrlBasePath = false
    } else {
      return { ok: false, code: 'invalidUrl', endpoint: endpointTemplate }
    }
  } else {
    // Endpoint starts with a non-APP_URL placeholder (e.g. "{{context.endpoint}}")
    return { ok: false, code: 'endpointMustDeclareStaticPath' }
  }

  const { pathParts, queryParts, fragmentParts, hasQuery, hasFragment } = splitUrlSections(remainingParts)

  // Compute the fixed path prefix before the first path placeholder.
  let fixedPathPrefix = ''
  let pathHasPlaceholders = false
  for (const part of pathParts) {
    if (part.kind === 'placeholder') {
      pathHasPlaceholders = true
      break
    }
    fixedPathPrefix += part.text
  }

  const effectiveFixedPathPrefix = `${usesAppUrlBasePath ? basePath : ''}${fixedPathPrefix}`.replace(/\/{2,}/g, '/')
  let normalizedFixedPrefix: string
  try {
    normalizedFixedPrefix = new URL(effectiveFixedPathPrefix, appUrlObj.origin).pathname.replace(/\/{2,}/g, '/')
  } catch {
    return { ok: false, code: 'invalidUrl', endpoint: endpointTemplate }
  }

  if (!normalizedFixedPrefix.startsWith(apiPathPrefix)) {
    // Distinguish a literal non-/api/ path (e.g. {{env.APP_URL}}/backend/workflows)
    // from an incomplete dynamic prefix (e.g. /api{{context.rest}} or /{{context.x}}).
    if (!pathHasPlaceholders) {
      return { ok: false, code: 'apiPathOnly', endpoint: endpointTemplate }
    }
    return { ok: false, code: 'endpointMustDeclareStaticPath' }
  }

  // Interpolate path segment by segment.
  const pathSegments = splitPathPartsIntoSegments(pathParts)
  const resolvedSegments: string[] = []
  const literalSegmentCheck: Array<{ index: number; text: string }> = []

  for (let segIdx = 0; segIdx < pathSegments.length; segIdx += 1) {
    const segParts = pathSegments[segIdx]
    const segHasPlaceholder = segParts.some((part) => part.kind === 'placeholder')

    if (!segHasPlaceholder) {
      const literalText = segParts.map((part) => (part.kind === 'literal' ? part.text : '')).join('')
      resolvedSegments.push(literalText)
      literalSegmentCheck.push({ index: segIdx, text: literalText })
      continue
    }

    let assembled = ''
    for (const part of segParts) {
      if (part.kind === 'literal') {
        assembled += part.text
        continue
      }
      const outcome = resolveToken(part.token)
      if (!outcome.resolved) {
        const encodedMatch = safeEncodeURIComponent(part.rawMatch)
        if (encodedMatch === null) {
          return { ok: false, code: 'unsafeInterpolatedSegment' }
        }
        assembled += encodedMatch
        continue
      }
      const rawValue = String(outcome.value)
      if (isUnsafePathPlaceholderValue(rawValue)) {
        return { ok: false, code: 'unsafeInterpolatedSegment' }
      }
      const encodedValue = safeEncodeURIComponent(rawValue)
      if (encodedValue === null) {
        return { ok: false, code: 'unsafeInterpolatedSegment' }
      }
      assembled += encodedValue
    }

    if (assembled.length === 0 || isDotSegment(assembled)) {
      return { ok: false, code: 'unsafeInterpolatedSegment' }
    }
    resolvedSegments.push(assembled)
  }

  const resolvedPath = resolvedSegments.join('/')
  const resolvedQuery = hasQuery ? interpolateEncodedParts(queryParts, resolveToken) : ''
  const resolvedFragment = hasFragment ? interpolateEncodedParts(fragmentParts, resolveToken) : ''
  if (resolvedQuery === null || resolvedFragment === null) {
    return { ok: false, code: 'unsafeInterpolatedSegment' }
  }

  const interpolatedRelative =
    resolvedPath +
    (hasQuery ? `?${resolvedQuery}` : '') +
    (hasFragment ? `#${resolvedFragment}` : '')

  const fullCandidate = usesAppUrlBasePath
    ? `${appUrl.replace(/\/+$/, '')}${interpolatedRelative}`
    : `${appUrlObj.origin}${interpolatedRelative}`

  const resolved = resolveConcreteCallApiUrl(fullCandidate, appUrl)
  if (!resolved.ok) return resolved

  const finalPathname = resolved.url.pathname

  // Defense-in-depth: confirm the normalized pathname still starts with the authored fixed prefix.
  if (!finalPathname.startsWith(normalizedFixedPrefix)) {
    return { ok: false, code: 'pathPrefixMismatch' }
  }

  // Confirm path interpolation did not alter segment count or any literal path segment.
  if (pathHasPlaceholders) {
    const expectedPathPrefix = usesAppUrlBasePath ? basePath : ''
    const relativeFinalPath =
      expectedPathPrefix && finalPathname.startsWith(expectedPathPrefix)
        ? finalPathname.slice(expectedPathPrefix.length)
        : finalPathname
    const expectedNormalizedSegments = resolvedPath.replace(/\/{2,}/g, '/').split('/')
    const actualNormalizedSegments = relativeFinalPath.split('/')
    if (actualNormalizedSegments.length !== expectedNormalizedSegments.length) {
      return { ok: false, code: 'pathPrefixMismatch' }
    }
    // Check that every static segment in the template (when no static dot-segments were present)
    // matches the final path segment (normalizing each literal segment through URL encoding so
    // non-ASCII or space literals still match WHATWG URL canonicalization).
    const templateHasStaticDotSegments = literalSegmentCheck.some((segment) => isDotSegment(segment.text))
    if (!templateHasStaticDotSegments) {
      const normalizedTemplateSegments = resolvedPath.replace(/\/{2,}/g, '/').split('/')
      for (let segmentIndex = 0; segmentIndex < normalizedTemplateSegments.length; segmentIndex += 1) {
        const expectedSeg = new URL(
          `/${normalizedTemplateSegments[segmentIndex]}`,
          'http://example.invalid',
        ).pathname.slice(1)
        if (actualNormalizedSegments[segmentIndex] !== expectedSeg) {
          return { ok: false, code: 'pathPrefixMismatch' }
        }
      }
    }
  }

  return resolved
}
