import { GET as currentGet, PUT as currentPut, openApi as currentOpenApi } from '../../settings/route'
import { deprecatedOpenApi, withLegacyRouteHeaders } from '../../../lib/legacyRoutes'

const SUCCESSOR_PATH = '/api/ledger_invoices/settings'

/**
 * @deprecated Use `/api/ledger_invoices/settings`. earliest-removal=0.13.0
 */
export const metadata = {
  path: '/sales_invoices_gl_posting/settings',
  GET: { requireAuth: true, requireFeatures: ['ledger_invoices.settings.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['ledger_invoices.settings.manage'] },
}

export const openApi = deprecatedOpenApi(currentOpenApi, SUCCESSOR_PATH)

export const GET = withLegacyRouteHeaders(currentGet, SUCCESSOR_PATH)
export const PUT = withLegacyRouteHeaders(currentPut, SUCCESSOR_PATH)
