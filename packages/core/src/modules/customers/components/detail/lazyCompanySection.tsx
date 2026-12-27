import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { Button } from '@open-mercato/ui/primitives/button'

function SectionStatus({ retry }: { retry?: () => void }) {
  const t = useT()
  return (
    <div data-company-section-pending tabIndex={-1} className="space-y-3">
      {retry ? (
        <>
          <ErrorMessage label={t('customers.companies.detail.sectionLoadError')} />
          <Button type="button" variant="outline" onClick={retry}>{t('customers.companies.detail.error.retry')}</Button>
        </>
      ) : <LoadingMessage label={t('customers.companies.detail.sectionLoading')} />}
    </div>
  )
}

export function lazyCompanySection<Props extends object>(load: () => Promise<React.ComponentType<Props>>) {
  function prepare() {
    return React.lazy(async () => {
      const Section = await load().catch(() => null)
      if (!Section) current = prepare()
      function Content({ input, retry }: { input: Props; retry: () => void }) {
        return Section ? <Section {...input} /> : <SectionStatus retry={retry} />
      }
      return { default: Content }
    })
  }

  let current = prepare()
  return function CompanySection(input: Props) {
    const [Body, setBody] = React.useState(() => current)
    return (
      <React.Suspense fallback={<SectionStatus />}>
        <Body input={input} retry={() => setBody(() => current)} />
      </React.Suspense>
    )
  }
}
