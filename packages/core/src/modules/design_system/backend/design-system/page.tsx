"use client"

import dynamic from 'next/dynamic'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Skeleton } from '@open-mercato/ui/primitives/skeleton'

function GalleryLoading() {
  const t = useT()
  return <Skeleton className="h-40 w-full" aria-label={t('design_system.gallery.loading')} />
}

// Keep this boundary in the client page so the shared backend route can load without the gallery.
const GalleryShell = dynamic(
  () => import('../../gallery/components/GalleryShell').then((module) => module.GalleryShell),
  { loading: GalleryLoading },
)

export default function DesignSystemGalleryPage() {
  return (
    <Page>
      <PageBody>
        <GalleryShell />
      </PageBody>
    </Page>
  )
}
