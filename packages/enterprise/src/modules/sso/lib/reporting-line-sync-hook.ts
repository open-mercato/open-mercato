import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'

export const SSO_REPORTING_LINE_SYNC_HOOK_DI_KEY = 'accessScopeReportingLineSync'

export type SsoManagerSyncInput = {
  tenantId: string
  organizationId: string | null
  userId: string
  managerUserId: string | null
  actorUserId: string | null
}

export type SsoReportingLineSyncHook = {
  syncSsoManager(input: SsoManagerSyncInput): Promise<unknown>
}

export function isSsoReportingLineSyncHook(candidate: unknown): candidate is SsoReportingLineSyncHook {
  return typeof candidate === 'object'
    && candidate !== null
    && typeof (candidate as Partial<SsoReportingLineSyncHook>).syncSsoManager === 'function'
}

export function resolveReportingLineSyncHook(container: SoftResolver): SsoReportingLineSyncHook | undefined {
  const candidate = tryResolve<unknown>(container, SSO_REPORTING_LINE_SYNC_HOOK_DI_KEY)
  return isSsoReportingLineSyncHook(candidate) ? candidate : undefined
}
