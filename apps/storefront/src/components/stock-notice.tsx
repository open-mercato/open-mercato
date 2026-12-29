'use client'

import * as React from 'react'
import Link from 'next/link'
import { Alert } from '@open-mercato/storefront-ui/primitives/alert'
import { Button } from '@open-mercato/storefront-ui/primitives/button'
import { Input } from '@open-mercato/storefront-ui/primitives/input'
import { requestStockNotice, type StockNoticeFailure } from '@/app/actions/stock-notice'
import type { PageLink } from '@/lib/content-pages'
import type { MessageKey } from '@/i18n'
import { useT } from './translations'

const ERROR_KEYS: Record<StockNoticeFailure, MessageKey> = {
  invalid: 'stockNotice.error.invalid',
  rateLimited: 'stockNotice.error.rateLimited',
  unknown: 'stockNotice.error.unknown',
}

export type StockNoticeProps = {
  productId: string
  variantId: string | null
  /** Whether the shop can write back when the product returns. */
  canNotify: boolean
  /** Another variant of the same product can be bought now; without one the whole product is unavailable. */
  hasAlternative: boolean
  /** The shop's privacy policy, linked from the form that takes the address. */
  privacyPage?: PageLink | null
}

/**
 * Takes the place of the purchase row while the chosen product cannot be bought: says so once,
 * points to the variants that can, and, where the shop supports it, takes an address to write to.
 */
export function StockNotice({ productId, variantId, canNotify, hasAlternative, privacyPage = null }: StockNoticeProps) {
  const t = useT()
  const [email, setEmail] = React.useState('')
  const [sentTo, setSentTo] = React.useState<string | null>(null)
  const [error, setError] = React.useState<StockNoticeFailure | null>(null)
  const [pending, startTransition] = React.useTransition()
  const target = `${productId}:${variantId ?? ''}`
  const [sentFor, setSentFor] = React.useState<string | null>(null)

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    startTransition(async () => {
      const result = await requestStockNotice({ productId, variantId, email })
      if (result.ok) {
        setSentTo(email.trim())
        setSentFor(target)
        setError(null)
        return
      }
      setError(result.reason)
    })
  }

  return (
    <div className="flex flex-col gap-4">
      <Alert status="neutral" title={t(hasAlternative ? 'product.unavailable.variant' : 'product.unavailable.product')}>
        {hasAlternative ? t('product.unavailable.other') : null}
      </Alert>
      {canNotify && sentFor === target && sentTo ? (
        <Alert status="success">{t('stockNotice.sent', { email: sentTo })}</Alert>
      ) : canNotify ? (
        <form onSubmit={submit} noValidate className="flex flex-col gap-3">
          <Input.Field label={t('stockNotice.email')} error={error ? t(ERROR_KEYS[error]) : undefined}>
            <Input
              type="email"
              name="email"
              size="lg"
              autoComplete="email"
              inputMode="email"
              autoCapitalize="none"
              spellCheck={false}
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </Input.Field>
          <Button type="submit" size="lg" fullWidth loading={pending}>{t('stockNotice.submit')}</Button>
          {privacyPage ? (
            <p className="text-sf-body-xs text-muted-foreground">
              {`${t('stockNotice.privacy')} `}
              <Link href={privacyPage.href} className="rounded-sf-badge text-foreground underline underline-offset-4 outline-none focus-visible:shadow-focus">{privacyPage.title}</Link>
            </p>
          ) : null}
        </form>
      ) : null}
    </div>
  )
}
