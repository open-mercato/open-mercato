import { EmptyScreen } from '@/components/empty-screen'
import { getStorefrontContext } from '@/lib/api'
import { loadSuggestedProducts } from '@/lib/load-listing'
import { createTranslator } from '@/i18n'

export default async function NotFound() {
  const [context, products] = await Promise.all([getStorefrontContext(), loadSuggestedProducts()])
  const t = createTranslator(context.effectiveLocale)
  return <EmptyScreen title={t('notFound.title')} action={{ href: '/products', label: t('notFound.shop') }} products={products} t={t} />
}
