import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { ssoConfigIdSchema } from '../../../data/validators'
import { SsoConfigError } from '../../../services/ssoConfigService'
import { resolveSsoAdminContext, SsoAdminAuthError } from '../../admin-context'

export async function resolveSsoAdminConfigContext(req: Request, params: Promise<{ id: string }>) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) throw new SsoAdminAuthError('Unauthorized', 401, { key: 'sso.errors.unauthorized' })
  const { id } = await params
  const parsed = ssoConfigIdSchema.safeParse(id)
  if (!parsed.success) {
    throw new SsoConfigError('SSO configuration not found', 404, { key: 'sso.admin.error.notFound' })
  }
  const container = await createRequestContainer()
  const { scope } = await resolveSsoAdminContext(req, container, auth)
  return { scope, id: parsed.data, container }
}
