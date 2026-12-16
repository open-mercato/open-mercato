import { invalidateLegalDocumentCache, type ContentCacheServiceLike } from '../lib/cache'
import { tryResolve, type ResolvableContainer } from '../lib/tryResolve'

export const metadata = {
  event: 'content.legal_document.published',
  persistent: false,
  id: 'content:invalidate-legal-document-cache',
}

export default async function handle(
  payload: unknown,
  ctx: ResolvableContainer & { container?: ResolvableContainer },
): Promise<void> {
  const data = (payload ?? {}) as Record<string, unknown>
  const tenantId = typeof data.tenantId === 'string' && data.tenantId.length > 0 ? data.tenantId : null
  const kind = typeof data.kind === 'string' && data.kind.length > 0 ? data.kind : null
  const cache = tryResolve<ContentCacheServiceLike>(ctx.container ?? ctx, 'cache')
  await invalidateLegalDocumentCache(cache, tenantId, kind)
}
