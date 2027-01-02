import { resolveScopedRouteContext, routeErrorResponse, type ScopedRouteContext } from './routeContext'

/**
 * @deprecated Use `ScopedRouteContext` from `./routeContext`. Kept because the
 * `@open-mercato/core/modules/sales_invoices_gl_posting/lib/settingsContext`
 * compatibility shim re-exports this file.
 */
export type SettingsContext = ScopedRouteContext

/**
 * @deprecated Use `resolveScopedRouteContext` from `./routeContext`.
 */
export async function resolveSettingsContext(req: Request): Promise<SettingsContext> {
  return resolveScopedRouteContext(req)
}

/**
 * @deprecated Use `routeErrorResponse` from `./routeContext` with the settings messages.
 */
export async function settingsErrorResponse(err: unknown, label: string) {
  return routeErrorResponse(err, label, {
    busy: {
      key: 'ledger_invoices.errors.settingsBusy',
      fallback: 'The settings are being saved by someone else. Try again.',
    },
    invalid: {
      key: 'ledger_invoices.errors.invalidRequest',
      fallback: 'The settings request is invalid.',
    },
    failureCode: 'ledger_invoices.settings_route_failed',
  })
}
