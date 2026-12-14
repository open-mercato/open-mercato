import { ssoConfigIdSchema } from '../../../data/validators'
import { SsoConfigError } from '../../../services/ssoConfigService'
import { resolveSsoAdminContext } from '../../admin-context'

export async function resolveSsoAdminConfigContext(req: Request, params: Promise<{ id: string }>) {
  const { scope } = await resolveSsoAdminContext(req)
  const { id } = await params
  const parsed = ssoConfigIdSchema.safeParse(id)
  if (!parsed.success) {
    throw new SsoConfigError('SSO configuration not found', 404, { key: 'sso.admin.error.notFound' })
  }
  return { scope, id: parsed.data }
}
