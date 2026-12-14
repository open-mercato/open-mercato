'use client'

import * as React from 'react'
import { z } from 'zod'

declare let __webpack_nonce__: string | undefined

const ContentSecurityPolicyContext = React.createContext<string | undefined>(undefined)

export function ContentSecurityPolicyProvider({ nonce, children }: { nonce?: string; children: React.ReactNode }) {
  const [documentNonce] = React.useState(nonce)
  React.useInsertionEffect(() => {
    if (!documentNonce) return
    const runtime = globalThis as typeof globalThis & { __webpack_nonce__?: string }
    runtime.__webpack_nonce__ = documentNonce
    __webpack_nonce__ = documentNonce
    // A strict CSP forbids eval: keep zod from compiling schemas with `new Function`. Its feature
    // probe is caught, but the browser still reports it as a CSP violation on every page.
    z.config({ jitless: true })
  }, [documentNonce])
  return <ContentSecurityPolicyContext.Provider value={documentNonce}>{children}</ContentSecurityPolicyContext.Provider>
}

export function useContentSecurityPolicyNonce(): string | undefined {
  return React.useContext(ContentSecurityPolicyContext)
}
