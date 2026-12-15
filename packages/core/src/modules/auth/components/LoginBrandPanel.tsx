"use client"

import { useContentSecurityPolicyNonce } from '@open-mercato/ui/theme/ContentSecurityPolicyProvider'

const BRAND_PANEL_STYLES = `
.om-login-brand-panel {
  background-image:
    radial-gradient(ellipse 13.5% 37.7% at 140.5% 79.2%, color-mix(in srgb, var(--brand-lime) 22%, transparent) 10.2%, color-mix(in srgb, var(--brand-lime) 19%, transparent) 32.6%, color-mix(in srgb, var(--brand-lime) 11%, transparent) 55.1%, color-mix(in srgb, var(--brand-lime) 4%, transparent) 77.5%, transparent 100%),
    radial-gradient(ellipse 15.8% 30.7% at 99.8% 60.8%, color-mix(in srgb, var(--brand-lime) 65%, transparent) 7.3%, color-mix(in srgb, var(--brand-lime) 55%, transparent) 30.5%, color-mix(in srgb, var(--brand-lime) 33%, transparent) 53.7%, color-mix(in srgb, var(--brand-lime) 10%, transparent) 76.8%, transparent 100%),
    radial-gradient(ellipse 14.8% 27.6% at 88.4% 43.9%, color-mix(in srgb, var(--brand-lime) 63%, transparent) 0.9%, color-mix(in srgb, var(--brand-lime) 53%, transparent) 25.6%, color-mix(in srgb, var(--brand-lime) 32%, transparent) 50.4%, color-mix(in srgb, var(--brand-lime) 10%, transparent) 75.2%, transparent 100%),
    radial-gradient(ellipse 38.4% 36.5% at 36.9% 31.6%, color-mix(in srgb, var(--card) 91%, transparent) 48.3%, color-mix(in srgb, var(--card) 77%, transparent) 61.3%, color-mix(in srgb, var(--card) 46%, transparent) 74.2%, color-mix(in srgb, var(--card) 15%, transparent) 87.1%, transparent 100%),
    radial-gradient(ellipse 53.4% 33.3% at -2.1% 49.9%, var(--card) 33%, color-mix(in srgb, var(--card) 84%, transparent) 49.8%, color-mix(in srgb, var(--card) 50%, transparent) 66.5%, color-mix(in srgb, var(--card) 16%, transparent) 83.3%, transparent 100%),
    radial-gradient(ellipse 24.6% 40.1% at 68.3% 105.0%, color-mix(in srgb, var(--brand-yellow) 98%, transparent) 32.6%, color-mix(in srgb, var(--brand-yellow) 83%, transparent) 49.5%, color-mix(in srgb, var(--brand-yellow) 49%, transparent) 66.3%, color-mix(in srgb, var(--brand-yellow) 16%, transparent) 83.2%, transparent 100%),
    radial-gradient(ellipse 32.8% 46.1% at 47.4% 118.6%, color-mix(in srgb, var(--brand-yellow) 98%, transparent) 42.9%, color-mix(in srgb, var(--brand-yellow) 82%, transparent) 57.2%, color-mix(in srgb, var(--brand-yellow) 49%, transparent) 71.4%, color-mix(in srgb, var(--brand-yellow) 16%, transparent) 85.7%, transparent 100%),
    radial-gradient(ellipse 25.6% 53.8% at 79.3% 74.5%, color-mix(in srgb, var(--brand-violet) 93%, transparent) 39.4%, color-mix(in srgb, var(--brand-violet) 78%, transparent) 54.6%, color-mix(in srgb, var(--brand-violet) 47%, transparent) 69.7%, color-mix(in srgb, var(--brand-violet) 15%, transparent) 84.9%, transparent 100%),
    radial-gradient(ellipse 28.8% 31.9% at 88.6% 45.9%, color-mix(in srgb, var(--brand-violet) 87%, transparent) 16.9%, color-mix(in srgb, var(--brand-violet) 73%, transparent) 37.7%, color-mix(in srgb, var(--brand-violet) 43%, transparent) 58.4%, color-mix(in srgb, var(--brand-violet) 14%, transparent) 79.2%, transparent 100%),
    radial-gradient(ellipse 42.4% 67.1% at 91.5% 74.5%, color-mix(in srgb, var(--brand-violet) 99%, transparent) 41.3%, color-mix(in srgb, var(--brand-violet) 83%, transparent) 56%, color-mix(in srgb, var(--brand-violet) 50%, transparent) 70.7%, color-mix(in srgb, var(--brand-violet) 16%, transparent) 85.3%, transparent 100%),
    radial-gradient(ellipse 34.0% 45.1% at 26.1% 95.4%, color-mix(in srgb, var(--brand-lime) 98%, transparent) 42.6%, color-mix(in srgb, var(--brand-lime) 83%, transparent) 56.9%, color-mix(in srgb, var(--brand-lime) 49%, transparent) 71.3%, color-mix(in srgb, var(--brand-lime) 16%, transparent) 85.6%, transparent 100%),
    radial-gradient(ellipse 36.4% 46.1% at -2.8% 92.5%, color-mix(in srgb, var(--brand-lime) 98%, transparent) 65.6%, color-mix(in srgb, var(--brand-lime) 82%, transparent) 74.2%, color-mix(in srgb, var(--brand-lime) 49%, transparent) 82.8%, color-mix(in srgb, var(--brand-lime) 16%, transparent) 91.4%, transparent 100%);
}
@media (orientation: portrait) {
  .om-login-brand-panel {
    background-image:
    radial-gradient(ellipse 61.1% 30.8% at 97.8% 65.5%, color-mix(in srgb, var(--brand-lime) 10%, transparent) 43%, color-mix(in srgb, var(--brand-lime) 8%, transparent) 57.2%, color-mix(in srgb, var(--brand-lime) 5%, transparent) 71.5%, color-mix(in srgb, var(--brand-lime) 2%, transparent) 85.7%, transparent 100%),
    radial-gradient(ellipse 6.4% 60.9% at 105.3% 63.2%, color-mix(in srgb, var(--brand-lime) 46%, transparent) 89.7%, color-mix(in srgb, var(--brand-lime) 39%, transparent) 92.3%, color-mix(in srgb, var(--brand-lime) 23%, transparent) 94.9%, color-mix(in srgb, var(--brand-lime) 7%, transparent) 97.4%, transparent 100%),
    radial-gradient(ellipse 34.4% 21.5% at 96.2% 62.1%, color-mix(in srgb, var(--brand-lime) 52%, transparent) 2.3%, color-mix(in srgb, var(--brand-lime) 44%, transparent) 26.7%, color-mix(in srgb, var(--brand-lime) 26%, transparent) 51.2%, color-mix(in srgb, var(--brand-lime) 8%, transparent) 75.6%, transparent 100%),
    radial-gradient(ellipse 47.0% 37.1% at 25.7% 36.0%, color-mix(in srgb, var(--card) 64%, transparent) 36.3%, color-mix(in srgb, var(--card) 54%, transparent) 52.2%, color-mix(in srgb, var(--card) 32%, transparent) 68.2%, color-mix(in srgb, var(--card) 10%, transparent) 84.1%, transparent 100%),
    radial-gradient(ellipse 64.7% 27.2% at 16.3% 49.0%, color-mix(in srgb, var(--card) 99%, transparent) 9.5%, color-mix(in srgb, var(--card) 84%, transparent) 32.1%, color-mix(in srgb, var(--card) 50%, transparent) 54.7%, color-mix(in srgb, var(--card) 16%, transparent) 77.4%, transparent 100%),
    radial-gradient(ellipse 45.0% 35.5% at 62.3% 109.4%, color-mix(in srgb, var(--brand-yellow) 70%, transparent) 22.2%, color-mix(in srgb, var(--brand-yellow) 59%, transparent) 41.6%, color-mix(in srgb, var(--brand-yellow) 35%, transparent) 61.1%, color-mix(in srgb, var(--brand-yellow) 11%, transparent) 80.5%, transparent 100%),
    radial-gradient(ellipse 45.1% 46.4% at 45.7% 115.3%, color-mix(in srgb, var(--brand-yellow) 92%, transparent) 26.1%, color-mix(in srgb, var(--brand-yellow) 78%, transparent) 44.5%, color-mix(in srgb, var(--brand-yellow) 46%, transparent) 63%, color-mix(in srgb, var(--brand-yellow) 15%, transparent) 81.5%, transparent 100%),
    radial-gradient(ellipse 61.6% 46.7% at 82.8% 97.3%, color-mix(in srgb, var(--brand-violet) 97%, transparent) 0%, color-mix(in srgb, var(--brand-violet) 82%, transparent) 25%, color-mix(in srgb, var(--brand-violet) 49%, transparent) 50%, color-mix(in srgb, var(--brand-violet) 16%, transparent) 75%, transparent 100%),
    radial-gradient(ellipse 38.0% 26.3% at 103.4% 43.0%, color-mix(in srgb, var(--brand-violet) 90%, transparent) 4.8%, color-mix(in srgb, var(--brand-violet) 76%, transparent) 28.6%, color-mix(in srgb, var(--brand-violet) 45%, transparent) 52.4%, color-mix(in srgb, var(--brand-violet) 14%, transparent) 76.2%, transparent 100%),
    radial-gradient(ellipse 52.0% 64.3% at 93.3% 75.7%, color-mix(in srgb, var(--brand-violet) 98%, transparent) 14.9%, color-mix(in srgb, var(--brand-violet) 82%, transparent) 36.2%, color-mix(in srgb, var(--brand-violet) 49%, transparent) 57.5%, color-mix(in srgb, var(--brand-violet) 16%, transparent) 78.7%, transparent 100%),
    radial-gradient(ellipse 42.9% 46.2% at 23.5% 93.3%, color-mix(in srgb, var(--brand-lime) 77%, transparent) 20.1%, color-mix(in srgb, var(--brand-lime) 65%, transparent) 40.1%, color-mix(in srgb, var(--brand-lime) 39%, transparent) 60.1%, color-mix(in srgb, var(--brand-lime) 12%, transparent) 80%, transparent 100%),
    radial-gradient(ellipse 49.3% 39.0% at 5.7% 97.1%, color-mix(in srgb, var(--brand-lime) 98%, transparent) 33.8%, color-mix(in srgb, var(--brand-lime) 82%, transparent) 50.4%, color-mix(in srgb, var(--brand-lime) 49%, transparent) 66.9%, color-mix(in srgb, var(--brand-lime) 16%, transparent) 83.5%, transparent 100%);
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
