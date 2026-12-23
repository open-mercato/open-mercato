import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { ContentPageBody } from '@/components/content-page-body'
import { PageContainer } from '@/components/page-container'
import { getContentPage, getStorefrontContext } from '@/lib/api'
import { isPageSlug } from '@/lib/content-pages'
import type { StorefrontPage } from '@/lib/types'
import { createTranslator } from '@/i18n'

type ContentPageProps = { params: Promise<{ slug: string }> }

async function loadPage({ params }: ContentPageProps): Promise<StorefrontPage> {
  const { slug } = await params
  const page = isPageSlug(slug) ? await getContentPage(slug) : null
  if (!page) notFound()
  return page
}

export async function generateMetadata(props: ContentPageProps): Promise<Metadata> {
  try {
    const page = await loadPage(props)
    return {
      title: page.seo?.title ?? page.title,
      description: page.seo?.description ?? undefined,
      alternates: page.seo?.canonical ? { canonical: page.seo.canonical } : undefined,
      robots: page.seo?.noindex ? { index: false, follow: true } : undefined,
    }
  } catch {
    return {}
  }
}

export default async function ContentPage(props: ContentPageProps) {
  const [page, context] = await Promise.all([loadPage(props), getStorefrontContext()])
  const t = createTranslator(context.effectiveLocale)
  const updated = Number.isNaN(Date.parse(page.updatedAt)) ? null : new Intl.DateTimeFormat(context.effectiveLocale, { dateStyle: 'long' }).format(new Date(page.updatedAt))
  return (
    <PageContainer className="pb-16 pt-5 lg:pt-6">
      <article className="mx-auto flex w-full flex-col gap-6 lg:max-w-2xl">
        <header className="flex flex-col gap-1">
          <h1 className="text-sf-display-s">{page.title}</h1>
          {updated ? <p className="text-sf-body-sm text-muted-foreground">{t('page.updated', { date: updated })}</p> : null}
        </header>
        <ContentPageBody body={page.body} fallback={t('page.unsupported')} />
      </article>
    </PageContainer>
  )
}
