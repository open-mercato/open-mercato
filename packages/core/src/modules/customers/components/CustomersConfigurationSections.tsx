"use client"

import * as React from 'react'
import dynamic from 'next/dynamic'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import { AddressFormatSettings } from './AddressFormatSettings'
import PipelineSettings from './PipelineSettings'
import DictionarySortSettings from './DictionarySortSettings'
import DictionarySettings from './DictionarySettings'

function SettingsSectionSkeleton() {
  return <section className="min-h-32 rounded-lg border bg-background p-4" aria-hidden="true" />
}

const CompanyLinkTypeSettings = dynamic(() => import('./CompanyLinkTypeSettings'), {
  ssr: false,
  loading: () => <SettingsSectionSkeleton />,
})

export default function CustomersConfigurationSections() {
  const [mounted, setMounted] = React.useState(false)
  const { payload, isReady, isLoading } = useBackendChrome()
  const canViewCompanyLinkTypes = hasFeature(payload?.grantedFeatures ?? [], 'customers.companies.view')

  React.useEffect(() => {
    setMounted(true)
  }, [])

  if (!mounted) {
    return (
      <>
        <SettingsSectionSkeleton />
        <SettingsSectionSkeleton />
        <SettingsSectionSkeleton />
        <SettingsSectionSkeleton />
        <SettingsSectionSkeleton />
      </>
    )
  }

  return (
    <>
      <AddressFormatSettings />
      <PipelineSettings />
      <DictionarySortSettings />
      <DictionarySettings />
      {!isReady && isLoading ? <SettingsSectionSkeleton /> : canViewCompanyLinkTypes ? <CompanyLinkTypeSettings /> : null}
    </>
  )
}
