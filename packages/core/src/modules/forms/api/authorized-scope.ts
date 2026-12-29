import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'

export type FormsAuthorizedScopeResolution =
  | {
      ok: true
      tenantId: string
      organizationId: string
    }
  | {
      ok: false
      response: Response
    }

export async function resolveAuthorizedFormsScope(input: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
}): Promise<FormsAuthorizedScopeResolution> {
  const tenantId = typeof input.auth.tenantId === 'string' && input.auth.tenantId.trim().length > 0
    ? input.auth.tenantId.trim()
    : null
  if (!tenantId) {
    const { translate } = await resolveTranslations()
    return {
      ok: false,
      response: NextResponse.json(
        { error: translate('forms.errors.tenant_required', 'Tenant scope required') },
        { status: 403 },
      ),
    }
  }

  let organizationId: string | null
  try {
    organizationId = await resolveAuthorizedOrganizationIdForRequest({
      container: input.container,
      auth: input.auth,
      request: input.request,
    })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return {
        ok: false,
        response: NextResponse.json(
          error.body,
          { status: error.status, ...(error.headers ? { headers: error.headers } : {}) },
        ),
      }
    }
    throw error
  }

  if (!organizationId) {
    return { ok: false, response: organizationScopeRequiredResponse() }
  }

  return { ok: true, tenantId, organizationId }
}
