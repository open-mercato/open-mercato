import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'attachments:attachment_quota_reservation': { reason: 'Short-lived upload quota reservations.' },
  },
}

export default dataExit
