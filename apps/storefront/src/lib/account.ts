import { cookies } from 'next/headers'
import { REFRESH_COOKIE, buildAccountRequest, readEnvironment, type AccountRequestOptions } from './api-core'
import { readIncoming } from './api'
import { ACCOUNT_MANAGE_FEATURE, grantsFeature } from './account-rules'

export type AccountProfile = { id: string; email: string; displayName: string; canManage: boolean }

type ProfileResponse = {
  ok: boolean
  user?: { id: string; email: string; displayName: string }
  resolvedFeatures?: string[]
  isPortalAdmin?: boolean
}

export type AccountResponse<T> = { status: number; body: T | null; setCookies: string[] }

export async function accountFetch<T>(path: string, options: Omit<AccountRequestOptions, 'refreshToken'>): Promise<AccountResponse<T>> {
  const refreshToken = (await cookies()).get(REFRESH_COOKIE)?.value ?? null
  const { url, init } = buildAccountRequest(path, await readIncoming(), readEnvironment(), { ...options, refreshToken })
  const response = await fetch(url, init)
  let body: T | null = null
  try {
    body = (await response.json()) as T
  } catch {
    body = null
  }
  return { status: response.status, body, setCookies: response.headers.getSetCookie() }
}

/** Read-only: safe in a server component. A missing or expired session reads as "no profile". */
export async function readProfile(): Promise<AccountProfile | null> {
  try {
    const { status, body } = await accountFetch<ProfileResponse>('/portal/profile', { method: 'GET' })
    if (status !== 200 || !body?.user) return null
    const canManage = body.isPortalAdmin === true || grantsFeature(body.resolvedFeatures ?? [], ACCOUNT_MANAGE_FEATURE)
    return { id: body.user.id, email: body.user.email, displayName: body.user.displayName, canManage }
  } catch (error) {
    console.error('[storefront] profile read failed', error)
    return null
  }
}
