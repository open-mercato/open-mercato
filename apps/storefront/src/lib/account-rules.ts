export const PASSWORD_MIN_LENGTH = 8
export const PASSWORD_MAX_LENGTH = 128
export const NAME_MAX_LENGTH = 255
export const EMAIL_MAX_LENGTH = 255
export const TOKEN_MAX_LENGTH = 512

export const ACCOUNT_MANAGE_FEATURE = 'portal.account.manage'

const SIGN_IN_NOTICES = ['verified', 'passwordReset', 'passwordChanged'] as const

export type SignInNotice = (typeof SIGN_IN_NOTICES)[number]

export function readSignInNotice(raw: string | string[] | undefined): SignInNotice | null {
  const value = Array.isArray(raw) ? raw[0] : raw
  return SIGN_IN_NOTICES.find((notice) => notice === value) ?? null
}

/** Tokens arrive in a link from an email; anything empty or oversized is treated as no token. */
export function readToken(raw: string | string[] | null | undefined): string | null {
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim()
  return value && value.length <= TOKEN_MAX_LENGTH ? value : null
}

export type PasswordFailure = 'passwordShort' | 'passwordLong'

export function checkNewPassword(password: string): PasswordFailure | null {
  if (password.length < PASSWORD_MIN_LENGTH) return 'passwordShort'
  if (password.length > PASSWORD_MAX_LENGTH) return 'passwordLong'
  return null
}

export type SignUpInput = { displayName: string; email: string; password: string }
export type SignUpFailure = 'missing' | PasswordFailure

export function checkSignUp(input: SignUpInput): SignUpFailure | null {
  if (!input.displayName || !input.email || !input.password) return 'missing'
  return checkNewPassword(input.password)
}

/** Same wildcard rules as the platform: `*` grants everything, `prefix.*` grants the prefix and all below it. */
export function grantsFeature(granted: string[], required: string): boolean {
  return granted.some((feature) => {
    if (feature === '*') return true
    if (feature.endsWith('.*')) {
      const prefix = feature.slice(0, -2)
      return required === prefix || required.startsWith(`${prefix}.`)
    }
    return feature === required
  })
}
