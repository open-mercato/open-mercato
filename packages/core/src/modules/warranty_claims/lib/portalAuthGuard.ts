import { NextResponse } from 'next/server'
import type { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  getCustomerAuthFromRequest,
  requireCustomerFeature,
  type CustomerAuthContext,
} from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'

export type LinkedCustomerAuthContext = CustomerAuthContext & { customerEntityId: string }

async function resolvePortalCustomerAuth(req: Request): Promise<CustomerAuthContext | Response> {
  const auth = await getCustomerAuthFromRequest(req)
  if (!auth) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { ok: false, error: translate('warranty_claims.errors.unauthorized', 'Unauthorized') },
      { status: 401 },
    )
  }
  return auth
}

export async function resolveLinkedCustomerAuth(req: Request): Promise<LinkedCustomerAuthContext | Response> {
  const auth = await resolvePortalCustomerAuth(req)
  if (auth instanceof Response) return auth
  if (!auth.customerEntityId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        ok: false,
        error: translate(
          'warranty_claims.errors.customerAccountNotLinked',
          'Customer account is not linked to a customer record',
        ),
      },
      { status: 403 },
    )
  }
  return auth as LinkedCustomerAuthContext
}

async function checkPortalCustomerFeatures(
  auth: CustomerAuthContext,
  requiredFeature: string | string[],
  container: Awaited<ReturnType<typeof createRequestContainer>>,
): Promise<Response | null> {
  const requiredFeatures = typeof requiredFeature === 'string' ? [requiredFeature] : requiredFeature
  try {
    await runWithDatabaseExecutionContext(
      { kind: 'tenant', tenantId: auth.tenantId, source: 'portal', operation: 'portal-auth' },
      async () => {
        await requireCustomerFeature(auth, requiredFeatures, container.resolve('customerRbacService'))
      },
    )
    return null
  } catch (error) {
    if (error instanceof Response) {
      if (error.status !== 403) return error
    } else {
      reportTelemetryError(error, {
        module: 'warranty_claims',
        code: 'warranty_claims.portal_authorization_failed',
      })
    }
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { ok: false, error: translate('customer_accounts.admin.errors.insufficientPermissions', 'Insufficient permissions') },
      { status: 403 },
    )
  }
}

export async function resolveAuthorizedCustomerAuth(
  req: Request,
  requiredFeature: string | string[],
  container: Awaited<ReturnType<typeof createRequestContainer>>,
): Promise<CustomerAuthContext | Response> {
  const auth = await resolvePortalCustomerAuth(req)
  if (auth instanceof Response) return auth
  return (await checkPortalCustomerFeatures(auth, requiredFeature, container)) ?? auth
}

export async function resolveAuthorizedLinkedCustomerAuth(
  req: Request,
  requiredFeature: string | string[],
  container: Awaited<ReturnType<typeof createRequestContainer>>,
): Promise<LinkedCustomerAuthContext | Response> {
  const auth = await resolveLinkedCustomerAuth(req)
  if (auth instanceof Response) return auth
  return (await checkPortalCustomerFeatures(auth, requiredFeature, container)) ?? auth
}
