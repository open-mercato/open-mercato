'use client'

import * as React from 'react'
import Link from 'next/link'
import { Tag, Trash2, X } from 'lucide-react'
import { AspectRatio } from '@open-mercato/storefront-ui/primitives/aspect-ratio'
import { Badge } from '@open-mercato/storefront-ui/primitives/badge'
import { Button } from '@open-mercato/storefront-ui/primitives/button'
import { Input } from '@open-mercato/storefront-ui/primitives/input'
import { Toast } from '@open-mercato/storefront-ui/primitives/toast'
import { applyPromoCode, removeCartLine, removePromotion, updateCartLine, type CartActionResult } from '@/app/actions/cart'
import type { CartLineModel } from '@/lib/cart-view'
import type { MessageKey } from '@/i18n'
import { useT } from './translations'

const ERROR_KEYS: Partial<Record<Exclude<CartActionResult, { ok: true }>['reason'], MessageKey>> = {
  cart_changed: 'cart.error.changed',
  cart_locked: 'cart.error.locked',
  cart_busy: 'cart.error.busy',
  quantity_below_minimum: 'cart.error.quantity',
  quantity_invalid_increment: 'cart.error.quantity',
  product_unavailable: 'cart.error.unavailable',
  product_not_priceable: 'cart.error.notPriceable',
}

function useCartMutation() {
  const t = useT()
  const { toast } = Toast.useToast()
  const [pending, startTransition] = React.useTransition()
  const run = React.useCallback((mutation: () => Promise<CartActionResult>, onFailure?: () => void) => {
    startTransition(async () => {
      const result = await mutation()
      if (result.ok) return
      onFailure?.()
      toast({ title: t(ERROR_KEYS[result.reason] ?? 'cart.error.unknown'), status: 'error' })
    })
  }, [t, toast])
  return { pending, run }
}

function CartLineRow({ line, updatedAt }: { line: CartLineModel; updatedAt: string }) {
  const t = useT()
  const { pending, run } = useCartMutation()
  const [quantity, setQuantity] = React.useState(line.quantity)
  React.useEffect(() => setQuantity(line.quantity), [line.quantity])

  const remove = () => run(() => removeCartLine({ lineId: line.id, expectedUpdatedAt: updatedAt }))
  const change = (next: number) => {
    setQuantity(next)
    run(() => updateCartLine({ lineId: line.id, quantity: next, expectedUpdatedAt: updatedAt }), () => setQuantity(line.quantity))
  }

  return (
    <li aria-busy={pending || undefined} className="flex gap-4 border-b border-border pb-5">
      <AspectRatio ratio={4 / 5} className="w-24 shrink-0 overflow-hidden rounded-sf-field bg-sf-surface">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {line.imageUrl ? <img src={line.imageUrl} alt="" loading="lazy" decoding="async" className={`size-full object-cover ${line.unavailable ? 'opacity-60' : ''}`} /> : null}
      </AspectRatio>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex items-start justify-between gap-3 text-sf-body">
          {line.href ? <Link href={line.href} className="rounded-sf-badge outline-none hover:underline focus-visible:shadow-focus">{line.name}</Link> : <span>{line.name}</span>}
          {line.unavailable ? null : <span className="shrink-0 tabular-nums">{line.total}</span>}
        </div>
        {line.variantText ? <span className="text-sf-body-sm text-muted-foreground">{line.variantText}</span> : null}
        {line.unavailable ? <Badge variant="sold-out" className="self-start">{t('cart.unavailable')}</Badge> : null}
        <div className="flex items-center justify-between pt-1.5">
          {line.unavailable ? <span /> : (
            <Input.Stepper
              value={quantity}
              onValueChange={change}
              min={line.limits.min}
              step={line.limits.step}
              max={line.limits.max ?? undefined}
              labels={{
                decrease: t('cart.quantity.decreaseFor', { name: line.name }),
                increase: t('cart.quantity.increaseFor', { name: line.name }),
                value: t('cart.quantity.labelFor', { name: line.name }),
              }}
            />
          )}
          <Button variant="link" size="sm" aria-label={t('cart.removeItem', { name: line.name })} leadingIcon={<Trash2 aria-hidden="true" className="size-4" />} className="text-muted-foreground" onClick={remove}>
            {t('cart.remove')}
          </Button>
        </div>
      </div>
    </li>
  )
}

export function CartLines({ lines, updatedAt, label }: { lines: CartLineModel[]; updatedAt: string; label: string }) {
  return (
    <ul aria-label={label} className="flex flex-col gap-5">
      {lines.map((line) => <CartLineRow key={line.id} line={line} updatedAt={updatedAt} />)}
    </ul>
  )
}

export type AppliedCode = { promotionId: string; label: string; code: string }

export function PromoCode({ applied, updatedAt }: { applied: AppliedCode[]; updatedAt: string }) {
  const t = useT()
  const { pending, run } = useCartMutation()
  const [code, setCode] = React.useState('')
  const [problem, setProblem] = React.useState<'empty' | 'invalid' | null>(null)
  const [open, setOpen] = React.useState(false)
  const [submitting, startSubmit] = React.useTransition()

  if (applied.length) {
    return (
      <ul className="flex flex-wrap gap-2" aria-busy={pending || undefined}>
        {applied.map((entry) => (
          <li key={entry.promotionId} className="flex h-10 w-fit items-center gap-2 rounded-sf-button bg-sf-surface-tint pl-3 pr-1 text-sf-body-sm">
            <Tag aria-hidden="true" className="size-4" />
            {entry.label}
            <button
              type="button"
              aria-label={t('cart.promo.remove', { code: entry.code })}
              onClick={() => run(() => removePromotion({ promotionId: entry.promotionId, expectedUpdatedAt: updatedAt }))}
              className="flex size-8 cursor-pointer items-center justify-center rounded-sf-badge outline-none focus-visible:shadow-focus"
            >
              <X aria-hidden="true" className="size-3.5" />
            </button>
          </li>
        ))}
      </ul>
    )
  }

  if (!open) {
    return (
      <Button type="button" variant="link" className="self-start px-0" leadingIcon={<Tag aria-hidden="true" className="size-4" />} onClick={() => setOpen(true)}>
        {t('cart.promo.add')}
      </Button>
    )
  }

  return (
    <form
      className="flex items-start gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (!code.trim()) {
          setProblem('empty')
          return
        }
        startSubmit(async () => {
          const result = await applyPromoCode({ code, expectedUpdatedAt: updatedAt })
          setProblem(result.ok ? null : 'invalid')
          if (result.ok) setCode('')
        })
      }}
    >
      <Input.Field label={t('cart.promo.label')} error={problem ? t(problem === 'empty' ? 'cart.promo.empty' : 'cart.promo.invalid') : undefined} className="min-w-0 flex-1">
        <Input value={code} autoFocus autoComplete="off" autoCapitalize="characters" onChange={(event) => { setCode(event.target.value); setProblem(null) }} />
      </Input.Field>
      <Button type="submit" variant="outline" className="mt-6.5" loading={submitting}>{t('cart.promo.apply')}</Button>
    </form>
  )
}
