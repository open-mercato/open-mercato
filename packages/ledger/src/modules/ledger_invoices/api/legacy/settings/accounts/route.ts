import { GET as currentGet, openApi as currentOpenApi } from '../../../settings/accounts/route'
import { deprecatedOpenApi, withLegacyRouteHeaders } from '../../../../lib/legacyRoutes'

const SUCCESSOR_PATH = '/api/ledger_invoices/settings/accounts'

/**
 * @deprecated Use `/api/ledger_invoices/settings/accounts`. earliest-removal=0.13.0
 */
export const metadata = {
  path: '/sales_invoices_gl_posting/settings/accounts',
  GET: { requireAuth: true, requireFeatures: ['ledger_invoices.settings.manage'] },
}

export const openApi = deprecatedOpenApi(currentOpenApi, SUCCESSOR_PATH)

export const GET = withLegacyRouteHeaders(currentGet, SUCCESSOR_PATH)
