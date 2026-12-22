"use client"

import { useContentSecurityPolicyNonce } from '@open-mercato/ui/theme/ContentSecurityPolicyProvider'

const BRAND_PANEL_STYLES = `
.om-login-brand-panel {
  background:
    radial-gradient(ellipse 77.8% 48.5% at 81.5% 50%, color-mix(in srgb, var(--brand-lime) 60%, transparent) 28%, transparent) right 53.1% / 27% 68% no-repeat,
    radial-gradient(ellipse 97.3% 64.2% at 1.3% 34.6%, var(--card) 64%, transparent) left top / 75% 81% no-repeat,
    radial-gradient(ellipse 48.5% 121.9% at 50% 125%, var(--brand-yellow) 45%, transparent) 88.2% bottom / 66% 32% no-repeat,
    radial-gradient(ellipse 75% 68.9% at 77.1% 70%, var(--brand-violet) 65%, transparent) right bottom / 48% 90% no-repeat,
    radial-gradient(ellipse 69.4% 133.9% at 29% 135.7%, var(--brand-lime) 71%, transparent) left bottom / 62% 56% no-repeat,
    var(--card);
}
@media (orientation: portrait) {
  .om-login-brand-panel {
    background:
      radial-gradient(ellipse 137.5% 48.2% at 139.6% 50%, color-mix(in srgb, var(--brand-lime) 80%, transparent) 10%, transparent) right 79.5% / 48% 56% no-repeat,
      radial-gradient(ellipse 89.5% 47.9% at 9.5% 50%, var(--card) 25%, transparent) left 55.8% / 95% 48% no-repeat,
      radial-gradient(ellipse 51% 122.2% at 52.1% 125.9%, var(--brand-yellow) 26%, transparent) right bottom / 96% 27% no-repeat,
      radial-gradient(ellipse 135% 74.7% at 136.7% 75.8%, var(--brand-violet) 61%, transparent) right bottom / 60% 91% no-repeat,
      radial-gradient(ellipse 84.3% 160% at 14.5% 161.8%, var(--brand-lime) 62%, transparent) left bottom / 83% 55% no-repeat,
      var(--card);
  }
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
