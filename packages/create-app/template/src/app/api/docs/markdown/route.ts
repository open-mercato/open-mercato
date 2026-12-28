import { modules } from '@/.mercato/generated/modules.runtime.generated'
import { apiRoutes } from '@/.mercato/generated/api-routes.generated'
import {
  API_DOCS_CALLER_SCOPED_HEADERS,
  buildApiDocsMarkdown,
  enforceApiDocsRateLimit,
  shouldExposeAccessControlMetadata,
} from '@open-mercato/core/modules/api_docs/lib/document'

export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  const rateLimitResponse = await enforceApiDocsRateLimit(req)
  if (rateLimitResponse) return rateLimitResponse

  const markdown = await buildApiDocsMarkdown({
    modules,
    apiRoutes,
    includeAccessControlMetadata: await shouldExposeAccessControlMetadata(req),
  })
  return new Response(markdown, {
    status: 200,
    headers: {
      ...API_DOCS_CALLER_SCOPED_HEADERS,
      'content-type': 'text/markdown; charset=utf-8',
    },
  })
}
