'use client'

import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'

export function DomainManagementLink() {
  const t = useT()
  if (useModuleEnabled('customer_accounts') === false) return null

  return (
    <Link className="underline" href="/backend/customer_accounts/settings/domain">
      {t('ecommerce.backend.store.domains.manageLink', 'Open domain management')}
    </Link>
  )
}
