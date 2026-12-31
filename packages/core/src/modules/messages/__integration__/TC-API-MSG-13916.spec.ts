import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['messages', 'staff', 'planner'] }

type LeaveState = {
  status: string | null
  rulesCount: number
}

async function readLeaveState(requestId: string, memberId: string): Promise<LeaveState> {
  return withClient(async (client) => {
    const leave = await client.query<{ status: string }>(
      'select status from staff_leave_requests where id = $1',
      [requestId],
    )
    const rules = await client.query<{ id: string }>(
      'select id from planner_availability_rules where subject_id = $1',
      [memberId],
    )
    return {
      status: leave.rows[0]?.status ?? null,
      rulesCount: rules.rows.length,
    }
  })
}

async function readMessageActionTaken(messageId: string): Promise<string | null> {
  return withClient(async (client) => {
    const res = await client.query<{ action_taken: string | null }>(
      'select action_taken from messages where id = $1',
      [messageId],
    )
    return res.rows[0]?.action_taken ?? null
  })
}

/**
 * TC-API-MSG-13916: Message button command spoofing & precedence hardening
 * Regression test for https://github.com/open-mercato/open-mercato/issues/13916
 */
test.describe('TC-API-MSG-13916: message action command provenance and default precedence', () => {
  test('refuses HTTP commandId, blocks stored spoofed commands, protects built-in Confirm, and allows visible attached objects for authorized approvers', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenScope(adminToken)
    const stamp = randomUUID().slice(0, 8)
    const password = `Msg13916!${stamp}Aa`

    let employeeRoleId: string | null = null
    let managerRoleId: string | null = null
    let outsiderRoleId: string | null = null
    let employeeUserId: string | null = null
    let managerUserId: string | null = null
    let outsiderUserId: string | null = null
    const memberId = randomUUID()
    const leaveRequestId = randomUUID()
    const otherLeaveRequestId = randomUUID()
    const messageIds: string[] = []

    try {
      employeeRoleId = await createRoleFixture(request, superadminToken, {
        name: `msg13916_emp_${stamp}`,
        tenantId: scope.tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: employeeRoleId,
        features: ['messages.view', 'messages.compose', 'messages.actions', 'staff.my_leave_requests.view'],
        organizations: [scope.organizationId],
      })

      managerRoleId = await createRoleFixture(request, superadminToken, {
        name: `msg13916_mgr_${stamp}`,
        tenantId: scope.tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: managerRoleId,
        features: ['messages.view', 'messages.compose', 'messages.actions', 'staff.leave_requests.manage'],
        organizations: [scope.organizationId],
      })

      outsiderRoleId = await createRoleFixture(request, superadminToken, {
        name: `msg13916_out_${stamp}`,
        tenantId: scope.tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: outsiderRoleId,
        features: ['messages.view', 'messages.compose', 'messages.actions'],
        organizations: [scope.organizationId],
      })

      const employeeEmail = `msg13916-emp-${stamp}@test.invalid`
      const managerEmail = `msg13916-mgr-${stamp}@test.invalid`
      const outsiderEmail = `msg13916-out-${stamp}@test.invalid`

      employeeUserId = await createUserFixture(request, superadminToken, {
        email: employeeEmail,
        password,
        organizationId: scope.organizationId,
        roles: [employeeRoleId],
        name: 'Employee 13916',
      })
      managerUserId = await createUserFixture(request, superadminToken, {
        email: managerEmail,
        password,
        organizationId: scope.organizationId,
        roles: [managerRoleId],
        name: 'Manager 13916',
      })
      outsiderUserId = await createUserFixture(request, superadminToken, {
        email: outsiderEmail,
        password,
        organizationId: scope.organizationId,
        roles: [outsiderRoleId],
        name: 'Outsider 13916',
      })

      const employeeToken = await getAuthToken(request, employeeEmail, password)
      const managerToken = await getAuthToken(request, managerEmail, password)
      const outsiderToken = await getAuthToken(request, outsiderEmail, password)

      await withClient(async (client) => {
        await client.query(
          `insert into staff_team_members (id, tenant_id, organization_id, display_name, user_id, created_at, updated_at)
           values ($1, $2, $3, $4, $5, now(), now())`,
          [memberId, scope.tenantId, scope.organizationId, 'Employee 13916', employeeUserId],
        )
        await client.query(
          `insert into staff_leave_requests (id, tenant_id, organization_id, member_id, start_date, end_date, timezone, status, submitted_by_user_id, created_at, updated_at)
           values ($1, $2, $3, $4, '2030-05-10', '2030-05-10', 'UTC', 'pending', $5, now(), now()),
                  ($6, $2, $3, $4, '2030-05-12', '2030-05-12', 'UTC', 'pending', $5, now(), now())`,
          [leaveRequestId, scope.tenantId, scope.organizationId, memberId, employeeUserId, otherLeaveRequestId],
        )
      })

      // 1. Control: employee cannot approve their own leave request directly -> 403.
      const directApprove = await apiRequest(request, 'POST', '/api/staff/leave-requests/accept', {
        token: employeeToken,
        data: { id: leaveRequestId },
      })
      expect(directApprove.status()).toBe(403)

      // 2. Step 2 exploit: HTTP compose with composer-supplied commandId is refused with 400.
      const spoofedCompose = await apiRequest(request, 'POST', '/api/messages', {
        token: employeeToken,
        data: {
          type: 'default',
          recipients: [{ userId: managerUserId, type: 'to' }],
          subject: `Lunch menu ${stamp}`,
          body: 'Today: pasta and salad',
          sourceEntityId: leaveRequestId,
          sendViaEmail: false,
          actionData: {
            actions: [
              { id: 'ok', label: 'Got it', commandId: 'staff.leave-requests.accept', isTerminal: true },
            ],
          },
        },
      })
      expect(spoofedCompose.status()).toBe(400)

      // Also refused on messages.confirmation and on draft PATCH.
      const spoofedConfirmCompose = await apiRequest(request, 'POST', '/api/messages', {
        token: employeeToken,
        data: {
          type: 'messages.confirmation',
          recipients: [{ userId: managerUserId, type: 'to' }],
          subject: `Spoofed confirm ${stamp}`,
          body: 'Please confirm',
          sourceEntityId: leaveRequestId,
          sendViaEmail: false,
          actionData: {
            actions: [
              { id: 'confirmation', label: 'Confirm', commandId: 'staff.leave-requests.accept', isTerminal: true },
            ],
          },
        },
      })
      expect(spoofedConfirmCompose.status()).toBe(400)

      const draftCreate = await apiRequest(request, 'POST', '/api/messages', {
        token: employeeToken,
        data: {
          type: 'default',
          isDraft: true,
          recipients: [{ userId: managerUserId, type: 'to' }],
          subject: `Draft ${stamp}`,
          body: 'Draft body',
          sendViaEmail: false,
        },
      })
      expect(draftCreate.status()).toBe(201)
      const draftId = expectId((await readJsonSafe<{ id?: string }>(draftCreate))?.id, 'draft id')
      messageIds.push(draftId)

      const spoofedDraftPatch = await apiRequest(request, 'PATCH', `/api/messages/${draftId}`, {
        token: employeeToken,
        data: {
          actionData: {
            actions: [
              { id: 'ok', label: 'Got it', commandId: 'staff.leave-requests.accept', isTerminal: true },
            ],
          },
        },
      })
      expect(spoofedDraftPatch.status()).toBe(400)

      // Sending a pre-existing stored draft that contains a commandId returns 409 and keeps it editable.
      const storedDraftId = randomUUID()
      messageIds.push(storedDraftId)
      await withClient(async (client) => {
        await client.query(
          `insert into messages (id, type, visibility, source_entity_id, sender_user_id, subject, body, body_format, priority, status, is_draft, action_data, send_via_email, tenant_id, organization_id, created_at, updated_at)
           values ($1, 'default', 'internal', $2, $3, $4, 'Stored pre-upgrade draft', 'text', 'normal', 'draft', true, $5::jsonb, false, $6, $7, now(), now())`,
          [
            storedDraftId,
            leaveRequestId,
            employeeUserId,
            `Stored draft spoof ${stamp}`,
            JSON.stringify({
              actions: [{ id: 'ok', label: 'Got it', commandId: 'staff.leave-requests.accept', isTerminal: true }],
            }),
            scope.tenantId,
            scope.organizationId,
          ],
        )
        await client.query(
          `insert into message_recipients (id, message_id, recipient_user_id, recipient_type, status, created_at)
           values ($1, $2, $3, 'to', 'unread', now())`,
          [randomUUID(), storedDraftId, managerUserId],
        )
      })
      const sendStoredDraft = await apiRequest(request, 'PATCH', `/api/messages/${storedDraftId}`, {
        token: employeeToken,
        data: { isDraft: false },
      })
      expect(sendStoredDraft.status()).toBe(409)

      // 3. Click-time enforcement on a pre-existing stored message carrying commandId + sourceEntityId.
      const storedSpoofId = randomUUID()
      messageIds.push(storedSpoofId)
      await withClient(async (client) => {
        await client.query(
          `insert into messages (id, type, visibility, source_entity_id, thread_id, sender_user_id, subject, body, body_format, priority, status, is_draft, sent_at, action_data, send_via_email, tenant_id, organization_id, created_at, updated_at)
           values ($1, 'default', 'internal', $2, $1, $3, $4, 'Stored pre-upgrade spoof', 'text', 'normal', 'sent', false, now(), $5::jsonb, false, $6, $7, now(), now())`,
          [
            storedSpoofId,
            leaveRequestId,
            employeeUserId,
            `Stored lunch menu ${stamp}`,
            JSON.stringify({
              actions: [{ id: 'ok', label: 'Got it', commandId: 'staff.leave-requests.accept', isTerminal: true }],
            }),
            scope.tenantId,
            scope.organizationId,
          ],
        )
        await client.query(
          `insert into message_recipients (id, message_id, recipient_user_id, recipient_type, status, created_at)
           values ($1, $2, $3, 'to', 'unread', now())`,
          [randomUUID(), storedSpoofId, managerUserId],
        )
      })

      const storedDetail = await apiRequest(request, 'GET', `/api/messages/${storedSpoofId}`, {
        token: managerToken,
      })
      expect(storedDetail.status()).toBe(200)
      const storedDetailBody = await readJsonSafe<{ actionData?: { actions?: unknown[] } | null }>(storedDetail)
      expect(storedDetailBody?.actionData).toBeNull()

      const storedClick = await apiRequest(request, 'POST', `/api/messages/${storedSpoofId}/actions/ok`, {
        token: managerToken,
        data: {},
      })
      expect(storedClick.status()).toBe(403)
      await expect(storedClick.json()).resolves.toMatchObject({ error: 'Action command is not allowed' })
      expect(await readMessageActionTaken(storedSpoofId)).toBeNull()
      expect(await readLeaveState(leaveRequestId, memberId)).toEqual({ status: 'pending', rulesCount: 0 })

      // 4. Variant: built-in Confirm button on messages.confirmation cannot be replaced (stored commandId or HTTP link collision).
      const storedConfirmSpoofId = randomUUID()
      messageIds.push(storedConfirmSpoofId)
      await withClient(async (client) => {
        await client.query(
          `insert into messages (id, type, visibility, source_entity_id, thread_id, sender_user_id, subject, body, body_format, priority, status, is_draft, sent_at, action_data, send_via_email, tenant_id, organization_id, created_at, updated_at)
           values ($1, 'messages.confirmation', 'internal', $2, $1, $3, $4, 'Stored confirm spoof', 'text', 'normal', 'sent', false, now(), $5::jsonb, false, $6, $7, now(), now())`,
          [
            storedConfirmSpoofId,
            leaveRequestId,
            employeeUserId,
            `Stored confirm ${stamp}`,
            JSON.stringify({
              actions: [{ id: 'confirmation', label: 'Got it', commandId: 'staff.leave-requests.accept', isTerminal: true }],
            }),
            scope.tenantId,
            scope.organizationId,
          ],
        )
        await client.query(
          `insert into message_recipients (id, message_id, recipient_user_id, recipient_type, status, created_at)
           values ($1, $2, $3, 'to', 'unread', now())`,
          [randomUUID(), storedConfirmSpoofId, managerUserId],
        )
      })

      const confirmDetail = await apiRequest(request, 'GET', `/api/messages/${storedConfirmSpoofId}`, {
        token: managerToken,
      })
      expect(confirmDetail.status()).toBe(200)
      const confirmDetailBody = await readJsonSafe<{
        actionData?: { actions?: Array<{ id?: string; commandId?: string; confirmRequired?: boolean; source?: string }> }
      }>(confirmDetail)
      expect(confirmDetailBody?.actionData?.actions?.[0]).toMatchObject({
        id: 'confirmation',
        commandId: 'messages.confirmations.confirm',
        confirmRequired: true,
        source: 'type_default',
      })

      const confirmClick = await apiRequest(request, 'POST', `/api/messages/${storedConfirmSpoofId}/actions/confirmation`, {
        token: managerToken,
        data: {},
      })
      expect(confirmClick.status()).toBe(200)
      await expect(confirmClick.json()).resolves.toMatchObject({
        ok: true,
        actionId: 'confirmation',
        result: expect.objectContaining({ confirmed: true }),
      })
      // Leave request remained pending; genuine confirmation was stored.
      expect(await readLeaveState(leaveRequestId, memberId)).toEqual({ status: 'pending', rulesCount: 0 })

      // Link action with colliding id 'confirmation' over HTTP also cannot replace Confirm.
      const linkCollisionCompose = await apiRequest(request, 'POST', '/api/messages', {
        token: employeeToken,
        data: {
          type: 'messages.confirmation',
          recipients: [{ userId: managerUserId, type: 'to' }],
          subject: `Confirm link collision ${stamp}`,
          body: 'Please confirm receipt',
          sendViaEmail: false,
          actionData: {
            actions: [{ id: 'confirmation', label: 'Fake link', href: '/backend/messages', isTerminal: true }],
          },
        },
      })
      expect(linkCollisionCompose.status()).toBe(201)
      const linkCollisionId = expectId((await readJsonSafe<{ id?: string }>(linkCollisionCompose))?.id, 'collision msg id')
      messageIds.push(linkCollisionId)

      const linkCollisionClick = await apiRequest(request, 'POST', `/api/messages/${linkCollisionId}/actions/confirmation`, {
        token: managerToken,
        data: {},
      })
      expect(linkCollisionClick.status()).toBe(200)
      await expect(linkCollisionClick.json()).resolves.toMatchObject({
        ok: true,
        actionId: 'confirmation',
        result: expect.objectContaining({ confirmed: true }),
      })

      // 5. Attached visible object path: employee & outsider denied (403); manager approves ONLY the attached leave request.
      const objectMsgCompose = await apiRequest(request, 'POST', '/api/messages', {
        token: employeeToken,
        data: {
          type: 'staff.leave_request_approval',
          recipients: [
            { userId: employeeUserId, type: 'to' },
            { userId: outsiderUserId, type: 'to' },
            { userId: managerUserId, type: 'to' },
          ],
          subject: `Leave request approval ${stamp}`,
          body: 'Please review my attached leave request',
          sourceEntityId: otherLeaveRequestId,
          sendViaEmail: false,
          objects: [
            {
              entityModule: 'staff',
              entityType: 'leave_request',
              entityId: leaveRequestId,
              actionRequired: true,
              actionType: 'approve',
              actionLabel: 'Got it',
            },
          ],
          actionData: {
            actions: [{ id: 'ack', label: 'Open messages', href: '/backend/messages', isTerminal: false }],
          },
        },
      })
      expect(objectMsgCompose.status(), await objectMsgCompose.text()).toBe(201)
      const objectMsgId = expectId((await readJsonSafe<{ id?: string }>(objectMsgCompose))?.id, 'object msg id')
      messageIds.push(objectMsgId)

      // Outsider without staff view cannot see the object or its command action, and click -> 403.
      const outsiderDetail = await apiRequest(request, 'GET', `/api/messages/${objectMsgId}`, {
        token: outsiderToken,
      })
      expect(outsiderDetail.status()).toBe(200)
      const outsiderBody = await readJsonSafe<{
        objects?: Array<{ id?: string; preview?: unknown; snapshot?: unknown }>
        actionData?: { actions?: Array<{ id?: string; commandId?: string }> } | null
      }>(outsiderDetail)
      const attachedObjectId = expectId(outsiderBody?.objects?.[0]?.id, 'attached object id')
      expect(outsiderBody?.objects?.[0]?.preview).toBeNull()
      expect(outsiderBody?.actionData?.actions?.some((a) => a.commandId)).toBe(false)

      const objectActionId = `object:${attachedObjectId}:approve`
      const outsiderClick = await apiRequest(request, 'POST', `/api/messages/${objectMsgId}/actions/${objectActionId}`, {
        token: outsiderToken,
        data: {},
      })
      expect(outsiderClick.status()).toBe(403)

      // Employee (who can view their own leave request) still gets 403 on approve -> leave stays pending.
      const employeeClick = await apiRequest(request, 'POST', `/api/messages/${objectMsgId}/actions/${objectActionId}`, {
        token: employeeToken,
        data: {},
      })
      expect(employeeClick.status()).toBe(403)
      expect(await readLeaveState(leaveRequestId, memberId)).toEqual({ status: 'pending', rulesCount: 0 })

      // Non-terminal link-only action still works for recipient.
      const linkActionClick = await apiRequest(request, 'POST', `/api/messages/${objectMsgId}/actions/ack`, {
        token: managerToken,
        data: {},
      })
      expect(linkActionClick.status()).toBe(200)
      await expect(linkActionClick.json()).resolves.toMatchObject({
        ok: true,
        actionId: 'ack',
        result: { redirect: '/backend/messages' },
      })

      // Manager sees the attached object preview, label is not spoofed to 'Got it', and clicking approves ONLY leaveRequestId (ignores forged payload.id & sourceEntityId).
      const managerDetail = await apiRequest(request, 'GET', `/api/messages/${objectMsgId}`, {
        token: managerToken,
      })
      expect(managerDetail.status()).toBe(200)
      const managerBody = await readJsonSafe<{
        objects?: Array<{ preview?: { title?: string } | null }>
        actionData?: { actions?: Array<{ id?: string; label?: string; labelKey?: string; commandId?: string; source?: string }> }
      }>(managerDetail)
      expect(managerBody?.objects?.[0]?.preview?.title).toBe('Leave request')
      const resolvedObjectAction = managerBody?.actionData?.actions?.find((a) => a.id === objectActionId)
      expect(resolvedObjectAction).toMatchObject({
        id: objectActionId,
        label: 'approve',
        labelKey: 'staff.notifications.leaveRequest.actions.approve',
        commandId: 'staff.leave-requests.accept',
        source: 'object',
      })

      const managerClick = await apiRequest(request, 'POST', `/api/messages/${objectMsgId}/actions/${objectActionId}`, {
        token: managerToken,
        data: { id: otherLeaveRequestId },
      })
      expect(managerClick.status(), await managerClick.text()).toBe(200)
      expect(await readLeaveState(leaveRequestId, memberId)).toEqual({ status: 'approved', rulesCount: 1 })
      expect(await readLeaveState(otherLeaveRequestId, memberId)).toEqual({ status: 'pending', rulesCount: 1 })
    } finally {
      await withClient(async (client) => {
        if (messageIds.length > 0) {
          await client.query('delete from action_logs where tenant_id = $1 and resource_id = any($2::text[])', [scope.tenantId, messageIds])
          await client.query('delete from message_confirmations where tenant_id = $1 and message_id = any($2::uuid[])', [scope.tenantId, messageIds])
          await client.query('delete from message_objects where message_id = any($1::uuid[])', [messageIds])
          await client.query('delete from message_recipients where message_id = any($1::uuid[])', [messageIds])
          await client.query('delete from messages where tenant_id = $1 and id = any($2::uuid[])', [scope.tenantId, messageIds])
        }
        await client.query('delete from planner_availability_rules where subject_id = $1', [memberId])
        await client.query('delete from staff_leave_requests where id = any($1::uuid[])', [[leaveRequestId, otherLeaveRequestId]])
        await client.query('delete from staff_team_members where id = $1', [memberId])
      })
      await deleteUserIfExists(request, superadminToken, employeeUserId)
      await deleteUserIfExists(request, superadminToken, managerUserId)
      await deleteUserIfExists(request, superadminToken, outsiderUserId)
      await deleteRoleIfExists(request, superadminToken, employeeRoleId)
      await deleteRoleIfExists(request, superadminToken, managerRoleId)
      await deleteRoleIfExists(request, superadminToken, outsiderRoleId)
    }
  })
})
