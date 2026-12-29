'use client'

import * as React from 'react'
import Link from 'next/link'
import { Check, Eye, EyeOff } from 'lucide-react'
import { Alert } from '@open-mercato/storefront-ui/primitives/alert'
import { Button } from '@open-mercato/storefront-ui/primitives/button'
import { Input, type InputProps } from '@open-mercato/storefront-ui/primitives/input'
import {
  changePassword,
  confirmEmail,
  requestPasswordReset,
  resetPassword,
  signIn,
  signUp,
  updateProfile,
  type PasswordChangeState,
  type ProfileState,
  type ResetConfirmState,
  type ResetRequestState,
  type SignInState,
  type SignUpState,
  type VerifyState,
} from '@/app/actions/account'
import { NAME_MAX_LENGTH, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, type PasswordFailure, type SignInNotice } from '@/lib/account-rules'
import type { MessageKey, Translate } from '@/i18n'
import { ACCOUNT_LINK, ACCOUNT_LINK_SMALL, AccountFrame } from './account-frame'
import { useT } from './translations'

const FORM = 'flex w-full flex-col gap-5'
const FOOTNOTE = 'flex flex-wrap gap-x-2 gap-y-1 text-sf-body text-muted-foreground'

const NOTICE_KEYS: Record<SignInNotice, MessageKey> = {
  verified: 'account.notice.verified',
  passwordReset: 'account.notice.passwordReset',
  passwordChanged: 'account.notice.passwordChanged',
}

function isPasswordFailure(error: string | null): error is PasswordFailure {
  return error === 'passwordShort' || error === 'passwordLong'
}

function passwordError(error: string | null, t: Translate): string | undefined {
  if (error === 'passwordShort') return t('account.error.passwordShort', { count: PASSWORD_MIN_LENGTH })
  if (error === 'passwordLong') return t('account.error.passwordLong', { count: PASSWORD_MAX_LENGTH })
  return undefined
}

/** Moves focus to the page title once a step has replaced the form, so the new state is read out. */
function useTitleFocus(active: boolean): React.RefObject<HTMLHeadingElement | null> {
  const titleRef = React.useRef<HTMLHeadingElement>(null)
  React.useEffect(() => {
    if (active) titleRef.current?.focus()
  }, [active])
  return titleRef
}

const PasswordInput = React.forwardRef<HTMLInputElement, Omit<InputProps, 'type' | 'trailingSlot'>>(function PasswordInput(props, ref) {
  const t = useT()
  const [visible, setVisible] = React.useState(false)
  return (
    <Input
      ref={ref}
      {...props}
      type={visible ? 'text' : 'password'}
      maxLength={PASSWORD_MAX_LENGTH}
      autoCapitalize="none"
      spellCheck={false}
      trailingSlot={(
        <Button type="button" variant="ghost" size="icon-sm" aria-label={t('account.showPassword')} aria-pressed={visible} onClick={() => setVisible((current) => !current)}>
          {visible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
        </Button>
      )}
    />
  )
})

function EmailInput(props: Omit<InputProps, 'type'>) {
  return <Input type="email" name="email" autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false} required {...props} />
}

function NewPasswordField({ name, label, error }: { name: string; label: string; error: string | null }) {
  const t = useT()
  return (
    <Input.Field label={label} helper={isPasswordFailure(error) ? undefined : t('account.passwordHelper', { count: PASSWORD_MIN_LENGTH })} error={passwordError(error, t)}>
      <PasswordInput name={name} autoComplete="new-password" minLength={PASSWORD_MIN_LENGTH} required />
    </Input.Field>
  )
}

const SIGN_IN_ERRORS: Record<NonNullable<SignInState['error']>, MessageKey> = {
  missing: 'account.error.missing',
  invalid: 'account.error.invalid',
  rateLimited: 'account.error.rateLimited',
  unknown: 'account.error.unknown',
}

export function SignInForm({ next, notice }: { next: string; notice: SignInNotice | null }) {
  const t = useT()
  const [state, action, pending] = React.useActionState(signIn, { error: null, email: '' } satisfies SignInState)
  return (
    <AccountFrame title={t('account.signIn')}>
      <form action={action} className={FORM}>
        {state.error ? <Alert status="error">{t(SIGN_IN_ERRORS[state.error])}</Alert> : notice ? <Alert status="success">{t(NOTICE_KEYS[notice])}</Alert> : null}
        <input type="hidden" name="next" value={next} />
        <Input.Field label={t('account.email')}>
          <EmailInput defaultValue={state.email} />
        </Input.Field>
        <div className="flex flex-col gap-2.5">
          <Input.Field label={t('account.password')}>
            <PasswordInput name="password" autoComplete="current-password" required />
          </Input.Field>
          <Link href="/forgot-password" className={`${ACCOUNT_LINK_SMALL} self-end`}>{t('account.forgotPassword')}</Link>
        </div>
        <Button type="submit" size="lg" fullWidth loading={pending}>{t('account.signIn')}</Button>
        <p className={FOOTNOTE}>
          {t('account.noAccount')}
          <Link href="/signup" className={`${ACCOUNT_LINK} text-foreground`}>{t('account.createAccount')}</Link>
        </p>
      </form>
    </AccountFrame>
  )
}

const SIGN_UP_ERRORS: Record<Exclude<NonNullable<SignUpState['error']>, PasswordFailure>, MessageKey> = {
  missing: 'account.error.signUpMissing',
  invalid: 'account.error.details',
  rateLimited: 'account.error.rateLimited',
  unknown: 'account.error.generic',
}

export function SignUpForm() {
  const t = useT()
  const [state, action, pending] = React.useActionState(signUp, { sent: false, error: null, email: '', displayName: '' } satisfies SignUpState)
  const titleRef = useTitleFocus(state.sent)
  if (state.sent) {
    return (
      <AccountFrame title={t('account.checkInbox')} titleRef={titleRef}>
        <p role="status" className="text-sf-body">{t('account.signUp.sent', { email: state.email })}</p>
        <p><Link href="/login" className={ACCOUNT_LINK}>{t('account.backToSignIn')}</Link></p>
      </AccountFrame>
    )
  }
  return (
    <AccountFrame title={t('account.createAccount')}>
      <form action={action} className={FORM}>
        {state.error && !isPasswordFailure(state.error) ? <Alert status="error">{t(SIGN_UP_ERRORS[state.error])}</Alert> : null}
        <Input.Field label={t('account.name')}>
          <Input name="displayName" autoComplete="name" maxLength={NAME_MAX_LENGTH} defaultValue={state.displayName} required />
        </Input.Field>
        <Input.Field label={t('account.email')}>
          <EmailInput defaultValue={state.email} />
        </Input.Field>
        <NewPasswordField name="password" label={t('account.password')} error={state.error} />
        <Button type="submit" size="lg" fullWidth loading={pending}>{t('account.createAccount')}</Button>
        <p className={FOOTNOTE}>
          {t('account.haveAccount')}
          <Link href="/login" className={`${ACCOUNT_LINK} text-foreground`}>{t('account.signIn')}</Link>
        </p>
      </form>
    </AccountFrame>
  )
}

const RESET_REQUEST_ERRORS: Record<NonNullable<ResetRequestState['error']>, MessageKey> = {
  missing: 'account.error.emailMissing',
  rateLimited: 'account.error.rateLimited',
  unknown: 'account.error.generic',
}

export function ResetRequestForm() {
  const t = useT()
  const [state, action, pending] = React.useActionState(requestPasswordReset, { sent: false, error: null, email: '' } satisfies ResetRequestState)
  const titleRef = useTitleFocus(state.sent)
  if (state.sent) {
    return (
      <AccountFrame title={t('account.checkInbox')} titleRef={titleRef}>
        <p role="status" className="text-sf-body">{t('account.reset.sent', { email: state.email })}</p>
        <p><Link href="/login" className={ACCOUNT_LINK}>{t('account.backToSignIn')}</Link></p>
      </AccountFrame>
    )
  }
  return (
    <AccountFrame title={t('account.reset.title')}>
      <form action={action} className={FORM}>
        {state.error && state.error !== 'missing' ? <Alert status="error">{t(RESET_REQUEST_ERRORS[state.error])}</Alert> : null}
        <Input.Field label={t('account.email')} error={state.error === 'missing' ? t(RESET_REQUEST_ERRORS.missing) : undefined}>
          <EmailInput defaultValue={state.email} />
        </Input.Field>
        <Button type="submit" size="lg" fullWidth loading={pending}>{t('account.reset.send')}</Button>
        <p>
          <Link href="/login" className={ACCOUNT_LINK}>{t('account.backToSignIn')}</Link>
        </p>
      </form>
    </AccountFrame>
  )
}

function ExpiredLink({ title }: { title: string }) {
  const t = useT()
  return (
    <AccountFrame title={title}>
      <Alert status="error">{t('account.error.linkExpired')}</Alert>
      <p><Link href="/forgot-password" className={ACCOUNT_LINK}>{t('account.reset.requestNew')}</Link></p>
    </AccountFrame>
  )
}

export function ResetPasswordForm({ token }: { token: string | null }) {
  const t = useT()
  const [state, action, pending] = React.useActionState(resetPassword, { error: null } satisfies ResetConfirmState)
  if (!token || state.error === 'expired') return <ExpiredLink title={t('account.newPassword.title')} />
  return (
    <AccountFrame title={t('account.newPassword.title')}>
      <form action={action} className={FORM}>
        {state.error === 'unknown' ? <Alert status="error">{t('account.error.generic')}</Alert> : null}
        <input type="hidden" name="token" value={token} />
        <NewPasswordField name="password" label={t('account.newPassword')} error={state.error} />
        <Button type="submit" size="lg" fullWidth loading={pending}>{t('account.newPassword.save')}</Button>
      </form>
    </AccountFrame>
  )
}

/** A button, not an automatic request: mail scanners open links, and an opened link must not use up the token. */
export function ConfirmEmailForm({ token }: { token: string | null }) {
  const t = useT()
  const [state, action, pending] = React.useActionState(confirmEmail, { error: null } satisfies VerifyState)
  const usableToken = state.error === 'expired' ? null : token
  return (
    <AccountFrame title={t('account.verify.title')}>
      {usableToken ? null : <Alert status="error">{t('account.error.linkExpired')}</Alert>}
      {state.error === 'unknown' ? <Alert status="error">{t('account.error.generic')}</Alert> : null}
      {usableToken ? (
        <form action={action} className={FORM}>
          <input type="hidden" name="token" value={usableToken} />
          <Button type="submit" size="lg" fullWidth loading={pending}>{t('account.verify.confirm')}</Button>
        </form>
      ) : (
        <p><Link href="/login" className={ACCOUNT_LINK}>{t('account.backToSignIn')}</Link></p>
      )}
    </AccountFrame>
  )
}

const PROFILE_ERRORS: Record<NonNullable<ProfileState['error']>, MessageKey> = {
  missing: 'account.error.nameMissing',
  unknown: 'account.error.generic',
}

export function ProfileForm({ displayName }: { displayName: string }) {
  const t = useT()
  const [state, action, pending] = React.useActionState(updateProfile, { saved: false, error: null, displayName } satisfies ProfileState)
  return (
    <form action={action} className={FORM}>
      {state.error === 'unknown' ? <Alert status="error">{t(PROFILE_ERRORS.unknown)}</Alert> : null}
      <Input.Field label={t('account.name')} error={state.error === 'missing' ? t(PROFILE_ERRORS.missing) : undefined}>
        <Input name="displayName" autoComplete="name" maxLength={NAME_MAX_LENGTH} defaultValue={state.displayName} required />
      </Input.Field>
      <div className="flex items-center gap-4">
        <Button type="submit" variant="outline" loading={pending}>{t('account.save')}</Button>
        <p role="status" className="flex items-center gap-1.5 text-sf-body-sm text-muted-foreground">
          {state.saved && !pending ? <><Check aria-hidden="true" className="size-4" />{t('account.saved')}</> : null}
        </p>
      </div>
    </form>
  )
}

const PASSWORD_CHANGE_ERRORS: Record<Exclude<NonNullable<PasswordChangeState['error']>, PasswordFailure>, MessageKey> = {
  missing: 'account.error.passwordMissing',
  currentInvalid: 'account.error.currentPassword',
  unknown: 'account.error.generic',
}

export function PasswordChangeForm() {
  const t = useT()
  const [state, action, pending] = React.useActionState(changePassword, { error: null } satisfies PasswordChangeState)
  return (
    <form action={action} className={FORM}>
      {state.error === 'missing' || state.error === 'unknown' ? <Alert status="error">{t(PASSWORD_CHANGE_ERRORS[state.error])}</Alert> : null}
      <Input.Field label={t('account.currentPassword')} error={state.error === 'currentInvalid' ? t(PASSWORD_CHANGE_ERRORS.currentInvalid) : undefined}>
        <PasswordInput name="currentPassword" autoComplete="current-password" required />
      </Input.Field>
      <NewPasswordField name="newPassword" label={t('account.newPassword')} error={state.error} />
      <Button type="submit" variant="outline" className="self-start" loading={pending}>{t('account.changePassword')}</Button>
    </form>
  )
}
