import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveWriteOrganizationIdOrDeny } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { badRequest, CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

export { parseBooleanFlag } from '@open-mercato/shared/lib/boolean'
export { sanitizeSearchTerm } from '@open-mercato/shared/lib/query/sanitizeSearchTerm'

export function parseIds(value?: string) {
  return value?.split(',').map((item) => item.trim()).filter(Boolean) ?? []
}

export const idsSchema = z.string().max(4096).refine((value) =>
  z.array(z.string().uuid()).min(1).max(100).safeParse(parseIds(value)).success,
)

export async function resolveRequestContext(
  req: Request,
  context: { auth?: AuthContext } | undefined,
  translate: Awaited<ReturnType<typeof resolveTranslations>>['translate'],
): Promise<CommandRuntimeContext> {
  const auth = context?.auth === undefined ? await getAuthFromRequest(req) : context.auth
  if (!auth?.tenantId) throw new CrudHttpError(401, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const organizationId = resolveWriteOrganizationIdOrDeny(scope, scope ? null : auth, { translate })
  if (!organizationId) {
    throw badRequest(translate('planner.availability.errors.organizationRequired', 'Organization context is required'))
  }
  return {
    container,
    auth,
    organizationScope: scope,
    selectedOrganizationId: organizationId,
    organizationIds: scope?.filterIds ?? [organizationId],
    request: req,
  }
}
