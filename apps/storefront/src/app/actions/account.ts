'use server'

import { revalidatePath } from 'next/cache'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { accountFetch } from '@/lib/account'
import {
  EMAIL_MAX_LENGTH,
  NAME_MAX_LENGTH,
  PASSWORD_MAX_LENGTH,
  checkNewPassword,
  checkSignUp,
  readToken,
  type PasswordFailure,
  type SignInNotice,
  type SignUpFailure,
} from '@/lib/account-rules'
import { REFRESH_COOKIE, SESSION_COOKIE, parseSessionCookies, readEnvironment, safeNextPath, sessionCookieOptions } from '@/lib/api-core'

export type SignInFailure = 'missing' | 'invalid' | 'rateLimited' | 'unknown'
export type SignInState = { error: SignInFailure | null; email: string }

export type SignUpState = {
  sent: boolean
  error: SignUpFailure | 'invalid' | 'rateLimited' | 'unknown' | null
  email: string
  displayName: string
}

export type ResetRequestState = { sent: boolean; error: 'missing' | 'rateLimited' | 'unknown' | null; email: string }
export type ResetConfirmState = { error: PasswordFailure | 'expired' | 'unknown' | null }
export type VerifyState = { error: 'expired' | 'unknown' | null }
export type ProfileState = { saved: boolean; error: 'missing' | 'unknown' | null; displayName: string }
export type PasswordChangeState = { error: PasswordFailure | 'missing' | 'currentInvalid' | 'unknown' | null }

function readField(formData: FormData, name: string): string {
  const value = formData.get(name)
  return typeof value === 'string' ? value : ''
}

function readEmail(formData: FormData): string {
  return readField(formData, 'email').trim().slice(0, EMAIL_MAX_LENGTH)
}

function signInAddress(notice: SignInNotice): string {
  return `/login?notice=${notice}`
}

async function clearSession(): Promise<void> {
  const cookieStore = await cookies()
  cookieStore.delete(SESSION_COOKIE)
  cookieStore.delete(REFRESH_COOKIE)
  revalidatePath('/', 'layout')
}

export async function signIn(_previous: SignInState, formData: FormData): Promise<SignInState> {
  const email = readEmail(formData)
  const password = readField(formData, 'password')
  if (!email || !password || password.length > PASSWORD_MAX_LENGTH) return { error: 'missing', email }

  const { organizationId } = readEnvironment()
  let sessionCookies: ReturnType<typeof parseSessionCookies> = []
  try {
    const { status, setCookies } = await accountFetch('/login', {
      method: 'POST',
      body: organizationId ? { email, password, organizationId } : { email, password },
    })
    if (status === 429) return { error: 'rateLimited', email }
    if (status === 400 || status === 401) return { error: 'invalid', email }
    if (status !== 200) return { error: 'unknown', email }
    sessionCookies = parseSessionCookies(setCookies)
  } catch (error) {
    console.error('[storefront] sign-in failed', error)
    return { error: 'unknown', email }
  }
  if (!sessionCookies.some((cookie) => cookie.name === SESSION_COOKIE)) return { error: 'unknown', email }

  const cookieStore = await cookies()
  for (const cookie of sessionCookies) cookieStore.set(cookie.name, cookie.value, sessionCookieOptions(cookie))
  revalidatePath('/', 'layout')
  redirect(safeNextPath(readField(formData, 'next')))
}

export async function signOut(): Promise<void> {
  try {
    await accountFetch('/portal/logout', { method: 'POST' })
  } catch (error) {
    console.error('[storefront] sign-out failed', error)
  }
  await clearSession()
  redirect('/')
}

/** The API answers the same for a new and a known address, so the page never tells whether an account exists. */
export async function signUp(_previous: SignUpState, formData: FormData): Promise<SignUpState> {
  const displayName = readField(formData, 'displayName').trim().slice(0, NAME_MAX_LENGTH)
  const email = readEmail(formData)
  const password = readField(formData, 'password')
  const failure = checkSignUp({ displayName, email, password })
  if (failure) return { sent: false, error: failure, email, displayName }

  const { organizationId } = readEnvironment()
  try {
    const { status, body } = await accountFetch<{ details?: unknown }>('/signup', {
      method: 'POST',
      body: organizationId ? { email, password, displayName, organizationId } : { email, password, displayName },
    })
    if (status === 202) return { sent: true, error: null, email, displayName }
    if (status === 429) return { sent: false, error: 'rateLimited', email, displayName }
    if (status === 400 && body?.details) return { sent: false, error: 'invalid', email, displayName }
  } catch (error) {
    console.error('[storefront] sign-up failed', error)
  }
  return { sent: false, error: 'unknown', email, displayName }
}

export async function requestPasswordReset(_previous: ResetRequestState, formData: FormData): Promise<ResetRequestState> {
  const email = readEmail(formData)
  if (!email) return { sent: false, error: 'missing', email }
  try {
    const { status } = await accountFetch('/password/reset-request', { method: 'POST', body: { email } })
    if (status === 200) return { sent: true, error: null, email }
    if (status === 429) return { sent: false, error: 'rateLimited', email }
  } catch (error) {
    console.error('[storefront] password reset request failed', error)
  }
  return { sent: false, error: 'unknown', email }
}

export async function resetPassword(_previous: ResetConfirmState, formData: FormData): Promise<ResetConfirmState> {
  const token = readToken(readField(formData, 'token'))
  if (!token) return { error: 'expired' }
  const password = readField(formData, 'password')
  const failure = checkNewPassword(password)
  if (failure) return { error: failure }
  try {
    const { status } = await accountFetch('/password/reset-confirm', { method: 'POST', body: { token, password } })
    if (status === 400) return { error: 'expired' }
    if (status !== 200) return { error: 'unknown' }
  } catch (error) {
    console.error('[storefront] password reset failed', error)
    return { error: 'unknown' }
  }
  await clearSession()
  redirect(signInAddress('passwordReset'))
}

export async function confirmEmail(_previous: VerifyState, formData: FormData): Promise<VerifyState> {
  const token = readToken(readField(formData, 'token'))
  if (!token) return { error: 'expired' }
  try {
    const { status } = await accountFetch('/email/verify', { method: 'POST', body: { token } })
    if (status === 400) return { error: 'expired' }
    if (status !== 200) return { error: 'unknown' }
  } catch (error) {
    console.error('[storefront] email confirmation failed', error)
    return { error: 'unknown' }
  }
  redirect(signInAddress('verified'))
}

export async function updateProfile(_previous: ProfileState, formData: FormData): Promise<ProfileState> {
  const displayName = readField(formData, 'displayName').trim().slice(0, NAME_MAX_LENGTH)
  if (!displayName) return { saved: false, error: 'missing', displayName }
  let status = 0
  try {
    status = (await accountFetch('/portal/profile', { method: 'PUT', body: { displayName } })).status
  } catch (error) {
    console.error('[storefront] profile update failed', error)
  }
  if (status === 401) redirect('/login?next=/account')
  if (status !== 200) return { saved: false, error: 'unknown', displayName }
  revalidatePath('/', 'layout')
  return { saved: true, error: null, displayName }
}

/** The API ends every session after a password change, so the buyer signs in again with the new one. */
export async function changePassword(_previous: PasswordChangeState, formData: FormData): Promise<PasswordChangeState> {
  const currentPassword = readField(formData, 'currentPassword')
  const newPassword = readField(formData, 'newPassword')
  if (!currentPassword || currentPassword.length > PASSWORD_MAX_LENGTH) return { error: 'missing' }
  const failure = checkNewPassword(newPassword)
  if (failure) return { error: failure }
  let status = 0
  try {
    status = (await accountFetch('/portal/password-change', { method: 'POST', body: { currentPassword, newPassword } })).status
  } catch (error) {
    console.error('[storefront] password change failed', error)
  }
  if (status === 401) redirect('/login?next=/account')
  if (status === 400) return { error: 'currentInvalid' }
  if (status !== 200) return { error: 'unknown' }
  await clearSession()
  redirect(signInAddress('passwordChanged'))
}
