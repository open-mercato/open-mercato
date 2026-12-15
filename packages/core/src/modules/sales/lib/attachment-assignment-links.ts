import type { AssignmentLinkProvider } from '@open-mercato/core/modules/attachments/lib/assignment-link-spec'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'

export const salesAttachmentAssignmentLinks: AssignmentLinkProvider = () => {
  const channel = getEntityIds(false).sales?.sales_channel
  if (!channel) return {}
  return {
    [channel]: {
      readPolicies: [{ route: 'sales/channels', feature: 'sales.channels.view' }],
      labelFields: ['name'],
      buildHref: ({ id }) => `/backend/sales/channels/${encodeURIComponent(id)}/edit`,
    },
  }
}
