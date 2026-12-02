"use client"

import * as React from 'react'
import { AddressFormatSettings } from './AddressFormatSettings'
import PipelineSettings from './PipelineSettings'
import DictionarySortSettings from './DictionarySortSettings'
import DictionarySettings from './DictionarySettings'
import { FreeMailDomainsSettings } from './FreeMailDomainsSettings'

function SettingsSectionSkeleton() {
  return <section className="min-h-32 rounded-lg border bg-background p-4" aria-hidden="true" />
}

export default function CustomersConfigurationSections() {
  const [mounted, setMounted] = React.useState(false)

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
      <FreeMailDomainsSettings />
    </>
  )
}
