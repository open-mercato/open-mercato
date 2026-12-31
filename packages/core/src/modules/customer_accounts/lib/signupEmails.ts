import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { defaultLocale, locales, type Locale } from '@open-mercato/shared/lib/i18n/config'
import { getSupportedLocales } from '@open-mercato/shared/lib/i18n/locale-set'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { sendEmail, type SendEmailOptions } from '@open-mercato/shared/lib/email/send'
import { getSecurityEmailBaseUrl } from '@open-mercato/shared/lib/url'
import CustomerSignupVerificationEmail from '@open-mercato/core/modules/customer_accounts/emails/CustomerSignupVerificationEmail'
import CustomerExistingAccountEmail from '@open-mercato/core/modules/customer_accounts/emails/CustomerExistingAccountEmail'
import { findOrganizationInTenant } from '@open-mercato/core/modules/customer_accounts/lib/organizationLookup'
import { urlForCustomerOrg } from '@open-mercato/core/modules/customer_accounts/lib/customerUrl'

const SIGNUP_EMAIL_DELIVERY_TIMEOUT_MS = 30_000

async function deliverSignupEmail(options: SendEmailOptions): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      sendEmail(options),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('[internal] Customer signup email delivery timed out'))
        }, SIGNUP_EMAIL_DELIVERY_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export type CustomerSignupVerificationEmailInput = {
  container: AppContainer
  em: EntityManager
  tenantId: string
  organizationId: string
  email: string
  verificationToken: string
  locale?: Locale
}

export type CustomerExistingAccountEmailInput = {
  container: AppContainer
  em: EntityManager
  tenantId: string
  organizationId: string
  email: string
}

export function resolvePortalLoginUrl(baseUrl: string, organizationSlug?: string | null): string {
  return organizationSlug
    ? `${baseUrl}/${organizationSlug}/portal/login`
    : `${baseUrl}/portal/login`
}

export function resolvePortalVerifyUrl(baseUrl: string, token: string, organizationSlug?: string | null): string {
  const route = organizationSlug
    ? `${baseUrl}/${organizationSlug}/portal/verify`
    : `${baseUrl}/portal/verify`
  return `${route}?token=${encodeURIComponent(token)}`
}

export function resolveSignupEmailLocale(rawLocale?: string | null): Locale {
  if (rawLocale && locales.includes(rawLocale as Locale) && getSupportedLocales().includes(rawLocale as Locale)) {
    return rawLocale as Locale
  }
  return defaultLocale
}

export async function sendCustomerSignupVerificationEmail(
  input: CustomerSignupVerificationEmailInput,
): Promise<void> {
  const locale = resolveSignupEmailLocale(input.locale)
  const translate = createFallbackTranslator(await loadDictionary(locale))

  let verifyUrl: string
  try {
    verifyUrl = await urlForCustomerOrg(
      input.organizationId,
      `/verify?token=${encodeURIComponent(input.verificationToken)}`,
      { container: input.container },
    )
  } catch {
    const orgRow = await findOrganizationInTenant(input.em, input.organizationId, input.tenantId)
    verifyUrl = resolvePortalVerifyUrl(getSecurityEmailBaseUrl(), input.verificationToken, orgRow?.slug ?? null)
  }

  const subject = translate('customer_accounts.signup.created.subject', 'Verify your portal account')
  const copy = {
    preview: translate('customer_accounts.signup.created.preview', 'Verify your portal account to finish sign-up.'),
    title: translate('customer_accounts.signup.created.title', 'Verify your portal account'),
    body: translate(
      'customer_accounts.signup.created.body',
      'Your account request was accepted. Confirm your email address to finish setting up portal access.',
    ),
    cta: translate('customer_accounts.signup.created.cta', 'Verify email address'),
    hint: translate(
      'customer_accounts.signup.created.hint',
      'This verification link expires in 24 hours. If you did not request this, you can ignore this email.',
    ),
  }

  await deliverSignupEmail({
    to: input.email,
    subject,
    react: CustomerSignupVerificationEmail({ verifyUrl, copy }),
    tenantId: input.tenantId,
    organizationId: input.organizationId,
  })
}

export async function sendCustomerExistingAccountEmail(
  input: CustomerExistingAccountEmailInput,
): Promise<void> {
  // Always render in the instance default locale so an unauthenticated caller
  // cannot pick the language delivered to an existing account owner's inbox.
  const translate = createFallbackTranslator(await loadDictionary(defaultLocale))

  let loginUrl: string
  try {
    loginUrl = await urlForCustomerOrg(input.organizationId, '/login', { container: input.container })
  } catch {
    const existingOrg = await findOrganizationInTenant(input.em, input.organizationId, input.tenantId)
    loginUrl = resolvePortalLoginUrl(getSecurityEmailBaseUrl(), existingOrg?.slug ?? null)
  }

  const subject = translate('customer_accounts.signup.existing.subject', 'You already have a portal account')
  const copy = {
    preview: translate('customer_accounts.signup.existing.preview', 'A sign-up attempt was made for an email that already has a portal account.'),
    title: translate('customer_accounts.signup.existing.title', 'You already have a portal account'),
    body: translate(
      'customer_accounts.signup.existing.body',
      'A sign-up request was made for this email address. You can sign in with your existing account. If you forgot your password, use the password reset option on the sign-in page.',
    ),
    cta: translate('customer_accounts.signup.existing.cta', 'Open sign-in page'),
    hint: translate(
      'customer_accounts.signup.existing.hint',
      'If this was not you, you can ignore this message. No new portal account was created.',
    ),
  }

  await deliverSignupEmail({
    to: input.email,
    subject,
    react: CustomerExistingAccountEmail({ loginUrl, copy }),
    tenantId: input.tenantId,
    organizationId: input.organizationId,
  })
}
