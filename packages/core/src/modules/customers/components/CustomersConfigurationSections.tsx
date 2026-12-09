"use client"

import * as React from 'react'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import { AddressFormatSettings } from './AddressFormatSettings'
import PipelineSettings from './PipelineSettings'
import DictionarySortSettings from './DictionarySortSettings'
import DictionarySettings from './DictionarySettings'
import CompanyLinkTypeSettings from './CompanyLinkTypeSettings'

function SettingsSectionSkeleton() {
  return <section className="min-h-32 rounded-lg border bg-background p-4" aria-hidden="true" />
}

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
