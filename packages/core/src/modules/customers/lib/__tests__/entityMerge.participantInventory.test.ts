import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listEntityMergeParticipants, resetEntityMergeParticipantsForTests } from '@open-mercato/shared/lib/entities/merge-participants'
import { registerAttachmentCustomerMergeParticipant } from '../../../attachments/lib/customer-merge-participant'
import { registerCartCustomerMergeParticipant } from '@open-mercato/cart/modules/cart/lib/customer-merge-participant'
import { registerCatalogCustomerMergeParticipant } from '../../../catalog/lib/customer-merge-participant'
import { registerConversationCustomerMergeParticipant } from '../../../communication_channels/lib/customer-merge-participant'
import { registerCustomerPortalMergeParticipant } from '../../../customer_accounts/lib/customer-merge-participant'
import { registerCustomerGroupMergeParticipant } from '@open-mercato/customer-groups/modules/customer_groups/lib/customer-merge-participant'
import { registerCustomerExternalMappingMergeParticipant } from '../../../integrations/lib/customer-merge-participant'
import { registerMessageCustomerMergeParticipant } from '../../../messages/lib/customer-merge-participant'
import { registerSalesCustomerMergeParticipant } from '../../../sales/lib/customer-merge-participant'
import { registerStaffCustomerMergeParticipant } from '../../../staff/lib/customer-merge-participant'
import { registerCustomerTranslationMergeParticipant } from '../../../translations/lib/customer-merge-participant'
import { registerWarrantyCustomerMergeParticipant } from '../../../warranty_claims/lib/customer-merge-participant'
import { registerWorkflowCustomerMergeParticipant } from '../../../workflows/lib/customer-merge-participant'

const SPEC_PARTICIPANT_IDS = [
  'assisted_selling.threads',
  'attachments.customer-records',
  'calendar_sync.event-links',
  'cart.customer',
  'catalog.customer-prices',
  'communication_channels.contact-person',
  'customer_accounts.portal-users',
  'customer_groups.memberships',
  'documents.customer-links',
  'integrations.external-mappings',
  'messages.customer-objects',
  'sales.customer-documents',
  'staff.customer-refs',
  'translations.entity',
  'warranty_claims.customer',
  'workflows.customer-task-bindings',
]

describe('customer merge participant inventory', () => {
  beforeEach(() => resetEntityMergeParticipantsForTests())
  afterAll(() => resetEntityMergeParticipantsForTests())

  it('registers exactly the participants listed in the spec Data Models table', () => {
    registerAttachmentCustomerMergeParticipant()
    registerCartCustomerMergeParticipant()
    registerCatalogCustomerMergeParticipant()
    registerConversationCustomerMergeParticipant()
    registerCustomerPortalMergeParticipant()
    registerCustomerGroupMergeParticipant()
    registerCustomerExternalMappingMergeParticipant()
    registerMessageCustomerMergeParticipant()
    registerSalesCustomerMergeParticipant()
    registerStaffCustomerMergeParticipant()
    registerCustomerTranslationMergeParticipant()
    registerWarrantyCustomerMergeParticipant()
    registerWorkflowCustomerMergeParticipant()
    const packagedParticipants = [
      ['documents', 'documents', 'documents.customer-links'],
      ['assisted-selling', 'assisted_selling', 'assisted_selling.threads'],
      ['calendar-sync', 'calendar_sync', 'calendar_sync.event-links'],
    ]
    for (const [packageName, moduleId, participantId] of packagedParticipants) {
      const source = readFileSync(join(__dirname, '../../../../../..', packageName, 'src/modules', moduleId, 'lib/customer-merge-participant.ts'), 'utf8')
      expect(source).toContain(`'${participantId}'`)
    }
    const registered = [
      ...listEntityMergeParticipants('customers:customer_entity').map((participant) => participant.id),
      ...packagedParticipants.map(([, , participantId]) => participantId),
    ]
    expect(registered.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))).toEqual(SPEC_PARTICIPANT_IDS)
  })
})
