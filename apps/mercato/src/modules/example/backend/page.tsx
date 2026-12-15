"use client"
import { Page, PageHeader, PageBody } from '@open-mercato/ui/backend/Page'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export default function ExampleAdminIndex() {
  const t = useT()

  return (
    <Page>
      <PageHeader title={t('example.admin.page.title', 'Example Admin')} description={t('example.admin.page.description', 'Demo resources for the example module.')} />
      <PageBody>
        <div className="rounded-lg border p-4">
          <div className="text-sm mb-2">{t('example.admin.page.resources', 'Resources')}</div>
          <ul className="list-disc list-inside text-sm space-y-1">
            <li>
              <Link className="underline" href="/backend/todos">{t('example.admin.page.todosList', 'Todos list')}</Link>
            </li>
            <li>
              <Link className="underline" href="/backend/storage-providers">{t('example.admin.page.storageDemo', 'Storage providers demo')}</Link>
            </li>
          </ul>
        </div>
      </PageBody>
    </Page>
  )
}
