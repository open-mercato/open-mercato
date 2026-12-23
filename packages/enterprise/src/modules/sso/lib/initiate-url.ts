export type SsoTarget = {
  configId: string
  handoff: string | null
}

export function buildSsoInitiateUrl(target: SsoTarget, returnUrl: string): string {
  const params = new URLSearchParams({ configId: target.configId, returnUrl })
  if (target.handoff) params.set('handoff', target.handoff)
  return `/api/sso/initiate?${params.toString()}`
}
