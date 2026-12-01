import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

export type RouteTranslate = (key: string, fallback: string) => string

/**
 * Reads a JSON request body. A body that is not valid JSON is a caller error,
 * answered with a translated 400 `INVALID_JSON` instead of reaching the
 * unexpected-error path.
 */
export async function readJsonBody(req: Request, translate: RouteTranslate): Promise<unknown> {
  try {
    return await req.json()
  } catch {
    throw new CrudHttpError(400, {
      error: translate('sales_invoices_gl_posting.errors.invalidJson', 'The request body is not valid JSON.'),
      code: 'INVALID_JSON',
    })
  }
}
