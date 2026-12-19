jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(async () => undefined),
  emitCrudUndoSideEffects: jest.fn(async () => undefined),
  setCustomFieldsIfAny: jest.fn(async () => undefined),
}))

import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { StaffTeamMemberActivity, StaffTeamMemberComment } from '../../data/entities'
import '../activities'
import '../comments'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const recordId = '33333333-3333-4333-8333-333333333333'
const authorId = '44444444-4444-4444-8444-444444444444'
const editorId = '55555555-5555-4555-8555-555555555555'
const targetId = '66666666-6666-4666-8666-666666666666'

type Kind = 'activity' | 'comment'

const commandIds: Record<Kind, string> = {
  activity: 'staff.team-member-activities.update',
  comment: 'staff.team-member-comments.update',
}

function harness(kind: Kind, auth: Record<string, unknown> = {}) {
  const record = kind === 'activity'
    ? Object.assign(new StaffTeamMemberActivity(), { id: recordId, tenantId, organizationId, activityType: 'note', body: 'Original', authorUserId: authorId })
    : Object.assign(new StaffTeamMemberComment(), { id: recordId, tenantId, organizationId, body: 'Original', authorUserId: authorId })
  const entityType = kind === 'activity' ? StaffTeamMemberActivity : StaffTeamMemberComment
  const em = {
    findOne: jest.fn(async (type: unknown) => (type === entityType ? record : null)),
    flush: jest.fn(async () => undefined),
    fork: () => em,
  }
  const ctx = {
    auth: { sub: editorId, tenantId, orgId: organizationId, ...auth },
    selectedOrganizationId: organizationId,
    container: { resolve: (key: string) => (key === 'em' ? em : {}) },
  } as unknown as CommandRuntimeContext
  return { ctx, record }
}

function updateHandler(kind: Kind): CommandHandler {
  return commandRegistry.get(commandIds[kind]) as CommandHandler
}

describe.each<Kind>(['activity', 'comment'])('staff team-member %s update author attribution', (kind) => {
  it.each([
    [{}, targetId],
    [{ isApiKey: true }, targetId],
    [{ isApiKey: true, isSuperAdmin: true }, targetId],
  ])('AC-1/AC-2: keeps the original author for actor %j supplying author %s', async (auth, authorUserId) => {
    const { ctx, record } = harness(kind, auth)
    await updateHandler(kind).execute({ id: recordId, body: 'Edited', authorUserId }, ctx)
    expect(record).toMatchObject({ body: 'Edited', authorUserId: authorId })
  })

  it('AC-3: lets a super-admin user reassign the author', async () => {
    const { ctx, record } = harness(kind, { isSuperAdmin: true })
    await updateHandler(kind).execute({ id: recordId, authorUserId: targetId }, ctx)
    expect(record.authorUserId).toBe(targetId)
  })
})
