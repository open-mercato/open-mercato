'use client'

import * as React from 'react'
import { Share } from 'lucide-react'
import { Button } from '@open-mercato/storefront-ui/primitives/button'
import { Toast } from '@open-mercato/storefront-ui/primitives/toast'
import { useT } from './translations'

/** Hands the page to the device's share sheet; where there is none, copies the address instead. */
export function ShareButton({ name, className }: { name: string; className?: string }) {
  const t = useT()
  const { toast } = Toast.useToast()

  const share = async () => {
    const url = window.location.href
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: name, url })
      } catch {
        return
      }
      return
    }
    try {
      await navigator.clipboard.writeText(url)
      toast({ title: t('product.share.copied'), status: 'success' })
    } catch {
      toast({ title: t('product.share.failed'), status: 'error' })
    }
  }

  return (
    <Button type="button" variant="secondary" size="icon-sm" aria-label={t('product.share', { name })} className={className} onClick={share}>
      <Share aria-hidden="true" />
    </Button>
  )
}
