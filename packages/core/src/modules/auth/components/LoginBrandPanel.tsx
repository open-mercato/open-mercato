"use client"

import { useContentSecurityPolicyNonce } from '@open-mercato/ui/theme/ContentSecurityPolicyProvider'

const BRAND_PANEL_STYLES = `
.om-login-brand-panel {
  background-image:
    radial-gradient(ellipse 34% 40% at 96% 42%, color-mix(in srgb, var(--brand-lime) 60%, transparent), transparent 76%),
    radial-gradient(ellipse 70% 38% at 14% 36%, var(--card) 15%, transparent 78%),
    radial-gradient(ellipse 52% 46% at 62% 102%, var(--brand-yellow), transparent 78%),
    radial-gradient(ellipse 52% 68% at 92% 72%, var(--brand-violet), transparent 82%),
    radial-gradient(ellipse 62% 52% at 16% 94%, var(--brand-lime), transparent 82%);
}
[data-auth-login] input:-webkit-autofill,
[data-auth-login] input:-webkit-autofill:hover,
[data-auth-login] input:-webkit-autofill:focus {
  -webkit-text-fill-color: var(--foreground);
  caret-color: var(--foreground);
  box-shadow: 0 0 0 1000px var(--background) inset;
}
`

export function LoginBrandPanel() {
  const nonce = useContentSecurityPolicyNonce()
  return (
    <div
      className="dark om-login-brand-panel absolute inset-0 overflow-hidden bg-card"
      aria-hidden="true"
      data-testid="login-brand-panel"
    >
      <style nonce={nonce}>{BRAND_PANEL_STYLES}</style>
    </div>
  )
}
