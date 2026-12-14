import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { OrganizationBrandingClient } from '../../../components/OrganizationBrandingClient'

export default function OrganizationBrandingPage() {
  return <OrganizationBrandingClient uploadUrl={isModuleEnabled('attachments') ? '/api/attachments' : null} />
}
