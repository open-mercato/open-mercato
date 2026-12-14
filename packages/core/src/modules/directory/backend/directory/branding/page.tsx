import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { OrganizationBrandingClient } from '../../../components/OrganizationBrandingClient'

export default function OrganizationBrandingPage() {
  return <OrganizationBrandingClient attachmentsEnabled={isModuleEnabled('attachments')} />
}
