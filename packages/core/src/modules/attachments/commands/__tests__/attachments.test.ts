/** @jest-environment node */

jest.mock('#generated/entities.ids.generated', () => ({
  E: { attachments: { attachment: 'attachments:attachment' } },
}))

jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class Attachment {},
  AttachmentPartition: class AttachmentPartition {},
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { deriveActionLogActionType } from '@open-mercato/core/modules/audit_logs/lib/projections'
import { ATTACHMENT_AUDIT_RESOURCE_KIND } from '../../lib/audit'
import {
  CREATE_ATTACHMENT_COMMAND_ID,
  DELETE_ATTACHMENT_COMMAND_ID,
  TRANSFER_ATTACHMENTS_COMMAND_ID,
  UPDATE_ATTACHMENT_COMMAND_ID,
  createAttachmentCommand,
  deleteAttachmentCommand,
  transferAttachmentsCommand,
  updateAttachmentCommand,
} from '../attachments'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const ATTACHMENT_ID = '44444444-4444-4444-8444-444444444444'
const COMPANY_ID = '55555555-5555-4555-8555-555555555555'

const dummyCtx = {
  container: { resolve: () => null },
  auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
  organizationScope: null,
  selectedOrganizationId: ORG_ID,
  organizationIds: [ORG_ID],
} as unknown as CommandRuntimeContext

describe('attachment audit commands', () => {
  it('registers all four non-undoable attachment mutation commands', () => {
    expect(commandRegistry.get(CREATE_ATTACHMENT_COMMAND_ID)).toBe(createAttachmentCommand)
    expect(commandRegistry.get(UPDATE_ATTACHMENT_COMMAND_ID)).toBe(updateAttachmentCommand)
    expect(commandRegistry.get(DELETE_ATTACHMENT_COMMAND_ID)).toBe(deleteAttachmentCommand)
    expect(commandRegistry.get(TRANSFER_ATTACHMENTS_COMMAND_ID)).toBe(transferAttachmentsCommand)

    expect(createAttachmentCommand.isUndoable).toBe(false)
    expect(updateAttachmentCommand.isUndoable).toBe(false)
    expect(deleteAttachmentCommand.isUndoable).toBe(false)
    expect(transferAttachmentsCommand.isUndoable).toBe(false)
  })

  it('builds a create action log with file id, parent record, and replayable: false', async () => {
    const log = await createAttachmentCommand.buildLog?.({
      input: {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        entityId: 'customers:customer_entity',
        recordId: COMPANY_ID,
        fileName: 'contract.pdf',
        fileSize: 12,
        buffer: Buffer.from('secret-bytes'),
        tags: ['signed'],
        assignmentsFromForm: [],
        customFieldValues: {},
      },
      result: {
        attachmentId: ATTACHMENT_ID,
        entityId: 'customers:customer_entity',
        recordId: COMPANY_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        mimeType: 'application/pdf',
        partitionCode: 'privateAttachments',
        item: {
          id: ATTACHMENT_ID,
          url: `/api/attachments/file/${ATTACHMENT_ID}`,
          fileName: 'contract.pdf',
          fileSize: 12,
          partitionCode: 'privateAttachments',
          content: null,
          tags: ['signed'],
          assignments: [{ type: 'customers:customer_entity', id: COMPANY_ID }],
        },
      },
      ctx: dummyCtx,
      snapshots: {},
    })

    expect(log).toEqual(expect.objectContaining({
      actionLabel: 'Upload attachment',
      resourceKind: ATTACHMENT_AUDIT_RESOURCE_KIND,
      resourceId: ATTACHMENT_ID,
      parentResourceKind: 'customers:customer_entity',
      parentResourceId: COMPANY_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      replayable: false,
      context: expect.objectContaining({
        fileName: 'contract.pdf',
        fileSize: 12,
        mimeType: 'application/pdf',
        partitionCode: 'privateAttachments',
        entityId: 'customers:customer_entity',
        recordId: COMPANY_ID,
        tags: ['signed'],
      }),
    }))
    expect(JSON.stringify(log)).not.toContain('secret-bytes')
    expect(deriveActionLogActionType({ commandId: CREATE_ATTACHMENT_COMMAND_ID, actionLabel: log?.actionLabel })).toBe('create')
  })

  it('builds an update action log with tag changes and parent record', async () => {
    const log = await updateAttachmentCommand.buildLog?.({
      input: {
        attachmentId: ATTACHMENT_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        tags: ['reviewed'],
        customFields: {},
      },
      result: {
        attachmentId: ATTACHMENT_ID,
        entityId: 'customers:customer_entity',
        recordId: COMPANY_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        fileName: 'contract.pdf',
        partitionCode: 'privateAttachments',
        tags: ['reviewed'],
        assignments: [],
        customFields: {},
        changes: { tags: { from: ['draft'], to: ['reviewed'] } },
      },
      ctx: dummyCtx,
      snapshots: {},
    })

    expect(log).toEqual(expect.objectContaining({
      actionLabel: 'Update attachment',
      resourceKind: ATTACHMENT_AUDIT_RESOURCE_KIND,
      resourceId: ATTACHMENT_ID,
      parentResourceKind: 'customers:customer_entity',
      parentResourceId: COMPANY_ID,
      replayable: false,
      changes: { tags: { from: ['draft'], to: ['reviewed'] } },
    }))
    expect(deriveActionLogActionType({ commandId: UPDATE_ATTACHMENT_COMMAND_ID, actionLabel: log?.actionLabel })).toBe('edit')
  })

  it('builds a delete action log with file id and parent record', async () => {
    const log = await deleteAttachmentCommand.buildLog?.({
      input: {
        attachmentId: ATTACHMENT_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      },
      result: {
        attachmentId: ATTACHMENT_ID,
        entityId: 'customers:customer_entity',
        recordId: COMPANY_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        fileName: 'contract.pdf',
        mimeType: 'application/pdf',
        fileSize: 12,
        partitionCode: 'privateAttachments',
      },
      ctx: dummyCtx,
      snapshots: {},
    })

    expect(log).toEqual(expect.objectContaining({
      actionLabel: 'Delete attachment',
      resourceKind: ATTACHMENT_AUDIT_RESOURCE_KIND,
      resourceId: ATTACHMENT_ID,
      parentResourceKind: 'customers:customer_entity',
      parentResourceId: COMPANY_ID,
      replayable: false,
      context: expect.objectContaining({
        fileName: 'contract.pdf',
        mimeType: 'application/pdf',
        fileSize: 12,
      }),
    }))
    expect(deriveActionLogActionType({ commandId: DELETE_ATTACHMENT_COMMAND_ID, actionLabel: log?.actionLabel })).toBe('delete')
  })

  it('builds a transfer action log classified as assign', async () => {
    const log = await transferAttachmentsCommand.buildLog?.({
      input: {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        entityId: 'customers:customer_entity',
        attachmentIds: [ATTACHMENT_ID],
        fromRecordId: 'old-company',
        toRecordId: COMPANY_ID,
      },
      result: {
        updated: 1,
        entityId: 'customers:customer_entity',
        fromRecordIds: ['old-company'],
        toRecordId: COMPANY_ID,
        attachmentIds: [ATTACHMENT_ID],
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      },
      ctx: dummyCtx,
      snapshots: {},
    })

    expect(log).toEqual(expect.objectContaining({
      actionLabel: 'Reassign attachments',
      resourceKind: ATTACHMENT_AUDIT_RESOURCE_KIND,
      resourceId: ATTACHMENT_ID,
      parentResourceKind: 'customers:customer_entity',
      parentResourceId: COMPANY_ID,
      replayable: false,
    }))
    expect(deriveActionLogActionType({ commandId: TRANSFER_ATTACHMENTS_COMMAND_ID, actionLabel: log?.actionLabel })).toBe('assign')
  })
})
