import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'

type RouteHandler = (req: Request) => Promise<Response>

/**
 * @deprecated Bridge for the routes of the former `sales_invoices_gl_posting` module id.
 * earliest-removal=0.13.0
 */
export function withLegacyRouteHeaders(handler: RouteHandler, successorPath: string): RouteHandler {
  return async (req: Request) => {
    const response = await handler(req)
    response.headers.set('Deprecation', 'true')
    response.headers.set('Link', `<${successorPath}>; rel="successor-version"`)
    return response
  }
}

export function deprecatedOpenApi(doc: OpenApiRouteDoc, successorPath: string): OpenApiRouteDoc {
  const methods: Record<string, OpenApiMethodDoc> = {}
  for (const [method, methodDoc] of Object.entries(doc.methods ?? {})) {
    if (!methodDoc) continue
    methods[method] = { ...methodDoc, deprecated: true, description: `Deprecated alias of ${successorPath}; removed in 0.13.0.` }
  }
  return { ...doc, summary: `${doc.summary} (deprecated alias)`, methods }
}
