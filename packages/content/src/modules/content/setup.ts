import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['content.legal_documents.view', 'content.legal_documents.manage'],
    admin: ['content.legal_documents.view', 'content.legal_documents.manage'],
    employee: ['content.legal_documents.view'],
  },
}

export default setup
