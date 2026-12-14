'use client'

import * as React from 'react'

export const DEFAULT_MFA_API_BASE = '/api/security/mfa'

export const MfaApiBaseContext = React.createContext<string>(DEFAULT_MFA_API_BASE)

type MfaApiBaseProviderProps = {
  base: string
  children?: React.ReactNode
}

export function MfaApiBaseProvider({ base, children }: MfaApiBaseProviderProps) {
  return <MfaApiBaseContext.Provider value={base}>{children}</MfaApiBaseContext.Provider>
}

export function useMfaApiBase(): string {
  return React.useContext(MfaApiBaseContext)
}

export function buildMfaApiPath(base: string, segment: string, ...params: string[]): string {
  const encoded = params.map((param) => `/${encodeURIComponent(param)}`).join('')
  return `${base}/${segment}${encoded}`
}
