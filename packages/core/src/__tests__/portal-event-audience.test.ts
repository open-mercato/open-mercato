import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  createModuleEvents,
  isOrganizationWidePortalEvent,
  isPortalBroadcastEvent,
} from '@open-mercato/shared/modules/events'

const packagesDir = resolve(__dirname, '../../..')
const ORGANIZATION_WIDE_EVENTS = ['example.todo_announcement.published']

type RecipientField = 'recipientUserId' | 'recipientUserIds' | 'portalRecipientUserIds'

// `null` marks an event that is declared but not emitted yet.
const RECIPIENT_FIELD_BY_EVENT: Record<string, RecipientField | null> = {
  'NOTIFICATION_SSE_EVENTS.CREATED': 'recipientUserId',
  'NOTIFICATION_SSE_EVENTS.BATCH_CREATED': 'recipientUserIds',
  'customer_accounts.email.verified': 'recipientUserId',
  'customer_accounts.password.reset': 'recipientUserId',
  'customer_accounts.user.locked': null,
  'customer_accounts.user.unlocked': null,
  'customer_accounts.user.updated': 'recipientUserId',
  'customer_groups.approval.approved': 'recipientUserIds',
  'customer_groups.approval.expired': 'recipientUserIds',
  'customer_groups.approval.rejected': 'recipientUserIds',
  'customer_groups.approval.requested': 'recipientUserIds',
  'customer_groups.approval.withdrawn': 'recipientUserIds',
  'forms.submission.revision_appended': 'portalRecipientUserIds',
  'forms.submission.submitted': 'portalRecipientUserIds',
  'staff.support_ticket.portal_updated': 'recipientUserIds',
  'staff.timesheets.time_report.portal_published': 'recipientUserIds',
  'warranty_claims.claim.comment_added': 'recipientUserIds',
  'warranty_claims.claim.portal_status_changed': 'recipientUserIds',
  'workflows.task.portal_assigned': 'recipientUserId',
}

function readEventDeclarations(): string[] {
  const moduleRoots = readdirSync(packagesDir)
    .map((packageName) => join(packagesDir, packageName, 'src', 'modules'))
    .concat(resolve(packagesDir, '../apps/mercato/src/modules'), join(packagesDir, 'create-app/template/src/modules'))
    .filter((root) => existsSync(root))
  return moduleRoots
    .flatMap((root) => readdirSync(root).map((moduleId) => join(root, moduleId, 'events.ts')))
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, ''))
}

function collectEventIds(flag: string): string[] {
  const declaration = new RegExp(`\\bid:\\s*'?([\\w.]+)(?:(?!\\bid:)[\\s\\S])*?${flag}`, 'g')
  return [...new Set(readEventDeclarations().flatMap((source) => [...source.matchAll(declaration)].map((match) => match[1])))].sort()
}

describe('portal event audience', () => {
  it('requires a recipient unless the definition opts into the whole organization', () => {
    createModuleEvents({
      moduleId: 'audience_test',
      events: [
        { id: 'audience_test.record.updated', label: 'Updated', portalBroadcast: true },
        { id: 'audience_test.record.announced', label: 'Announced', portalBroadcast: true, portalAudience: 'organization' },
        { id: 'audience_test.record.internal', label: 'Internal', portalAudience: 'organization' },
      ] as const,
    })

    expect(isPortalBroadcastEvent('audience_test.record.updated')).toBe(true)
    expect(isOrganizationWidePortalEvent('audience_test.record.updated')).toBe(false)
    expect(isOrganizationWidePortalEvent('audience_test.record.announced')).toBe(true)
    expect(isOrganizationWidePortalEvent('audience_test.record.internal')).toBe(false)
    expect(isOrganizationWidePortalEvent('audience_test.record.unknown')).toBe(false)
  })

  it('lists every shipped event that reaches all customers of an organization', () => {
    expect(collectEventIds("portalAudience:\\s*'organization'")).toEqual(ORGANIZATION_WIDE_EVENTS)
  })

  it('names the recipient field of every shipped portal event that is not organization-wide', () => {
    const expected = [...Object.keys(RECIPIENT_FIELD_BY_EVENT), ...ORGANIZATION_WIDE_EVENTS].sort()
    expect(collectEventIds('portalBroadcast:\\s*true')).toEqual(expected)
  })
})
