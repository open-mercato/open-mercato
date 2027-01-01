import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type {
  SsoManagerSyncInput,
  SsoReportingLineSyncHook,
} from '../../sso/lib/reporting-line-sync-hook'
import type { ReportingLineChangeResult } from '../commands/reportingLines'

const logger = createLogger('access_scopes').child({ component: 'reporting-line-sync' })

export type SsoManagerSyncResult =
  | { status: 'applied'; changed: boolean }
  | { status: 'protected' }
  | { status: 'rejected'; code: string | null }
  | { status: 'unavailable' }

function readErrorCode(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const code = (body as { code?: unknown }).code
  return typeof code === 'string' ? code : null
}

export class AccessScopeReportingLineSync implements SsoReportingLineSyncHook {
  constructor(private readonly container: AppContainer) {}

  async syncSsoManager(input: SsoManagerSyncInput): Promise<SsoManagerSyncResult> {
    const commandBus = tryResolve<CommandBus>(this.container, 'commandBus')
    if (!commandBus || !input.tenantId || !input.userId) return { status: 'unavailable' }
    const commandId = input.managerUserId ? 'access_scopes.reporting_lines.set' : 'access_scopes.reporting_lines.clear'
    const commandInput = input.managerUserId
      ? { userId: input.userId, managerUserId: input.managerUserId, source: 'sso' as const }
      : { userId: input.userId, source: 'sso' as const }
    try {
      const { result } = await commandBus.execute<typeof commandInput, ReportingLineChangeResult>(commandId, {
        input: commandInput,
        ctx: {
          container: this.container,
          auth: input.actorUserId
            ? { sub: input.actorUserId, tenantId: input.tenantId, orgId: input.organizationId }
            : null,
          tenantId: input.tenantId,
          organizationScope: null,
          selectedOrganizationId: null,
          organizationIds: null,
          systemActor: true,
        },
      })
      if (result.skipped === 'protected_source') return { status: 'protected' }
      return { status: 'applied', changed: result.changed }
    } catch (error) {
      if (!isCrudHttpError(error) || error.status >= 500) throw error
      const code = readErrorCode(error.body)
      logger.warn('SSO manager not applied to the reporting hierarchy', {
        tenantId: input.tenantId,
        userId: input.userId,
        status: error.status,
        code,
      })
      return { status: 'rejected', code }
    }
  }
}
