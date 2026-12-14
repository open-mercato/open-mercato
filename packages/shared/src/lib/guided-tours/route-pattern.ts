export type RouteParams = Record<string, string>

function splitSegments(value: string): string[] {
  return value.split('?')[0].split('#')[0].split('/').filter((segment) => segment.length > 0)
}

export function matchRoutePattern(pattern: string, pathname: string): RouteParams | null {
  const patternSegments = splitSegments(pattern)
  const pathSegments = splitSegments(pathname)
  if (patternSegments.length !== pathSegments.length) return null
  const params: RouteParams = {}
  for (let index = 0; index < patternSegments.length; index += 1) {
    const patternSegment = patternSegments[index]
    const pathSegment = pathSegments[index]
    if (patternSegment.startsWith(':') && patternSegment.length > 1) {
      let decoded: string
      try {
        decoded = decodeURIComponent(pathSegment)
      } catch {
        return null
      }
      params[patternSegment.slice(1)] = decoded
    } else if (patternSegment !== pathSegment) {
      return null
    }
  }
  return params
}

export function substituteRouteParams(pattern: string, params: Record<string, string | number>): string {
  const hasLeadingSlash = pattern.startsWith('/')
  const segments = pattern
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => {
      if (!segment.startsWith(':') || segment.length === 1) return segment
      const name = segment.slice(1)
      if (!Object.prototype.hasOwnProperty.call(params, name)) {
        throw new Error(`[internal] Missing route param: ${name}`)
      }
      return encodeURIComponent(String(params[name]))
    })
  return `${hasLeadingSlash ? '/' : ''}${segments.join('/')}`
}
