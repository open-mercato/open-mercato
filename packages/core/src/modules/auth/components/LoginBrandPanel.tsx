"use client"

import { useContentSecurityPolicyNonce } from '@open-mercato/ui/theme/ContentSecurityPolicyProvider'

const BRAND_PANEL_STYLES = `
@keyframes brand-drift-a {
  from { translate: 0 0; scale: 1; }
  to { translate: 14% -18%; scale: 1.15; }
}
@keyframes brand-drift-b {
  from { translate: 0 0; scale: 1; }
  to { translate: -16% 12%; scale: 0.9; }
}
.animate-brand-drift-a { animation: brand-drift-a 14s ease-in-out infinite alternate; }
.animate-brand-drift-b { animation: brand-drift-b 18s ease-in-out infinite alternate; }
@media (prefers-reduced-motion: reduce) {
  .animate-brand-drift-a, .animate-brand-drift-b { animation: none; }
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
    <div className="dark absolute inset-0 overflow-hidden bg-card" aria-hidden="true" data-testid="login-brand-panel">
      <style nonce={nonce}>{BRAND_PANEL_STYLES}</style>
      <div className="animate-brand-drift-a absolute -bottom-1/4 -left-1/4 h-3/5 w-3/4 rounded-full bg-brand-lime blur-3xl" />
      <div className="animate-brand-drift-b absolute -right-1/3 -bottom-1/4 h-full w-3/4 rotate-12 rounded-full bg-brand-violet blur-3xl" />
      <div className="animate-brand-drift-a absolute -bottom-1/3 left-1/4 h-1/2 w-3/5 -rotate-12 rounded-full bg-brand-yellow blur-3xl" />
      <div className="animate-brand-drift-b absolute -left-1/3 top-1/4 h-2/5 w-full -rotate-12 rounded-full bg-card blur-3xl" />
      <div className="animate-brand-drift-a absolute -right-1/4 bottom-1/4 h-1/4 w-1/2 rotate-45 rounded-full bg-brand-lime opacity-70 blur-3xl" />
    </div>
  )
}
