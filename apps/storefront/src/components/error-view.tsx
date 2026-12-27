'use client'

import { Button } from '@open-mercato/storefront-ui/primitives/button'
import { useT } from './translations'

export function ErrorView({ reset }: { error: Error; reset: () => void }) {
  const t = useT()
  return (
    <section className="flex flex-col items-start gap-5 px-sf-gutter-sm pb-16 pt-6 sm:px-sf-gutter-md lg:pt-10">
      <h1 className="text-sf-title lg:text-sf-display-s">{t('error.title')}</h1>
      <Button size="lg" onClick={reset}>{t('error.retry')}</Button>
    </section>
  )
}
