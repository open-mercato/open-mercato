import { randomInt, randomUUID } from 'crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createStaffTeamMemberFixture,
  deleteStaffEntityIfExists,
} from '@open-mercato/core/helpers/integration/staffFixtures'
import { extractOperation, undoByToken } from '@open-mercato/core/helpers/integration/undoHarness'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

/**
 * TC-STAFF-13960: leave-request row locking and session-derived approver/submitter (#13960).
 *
 * Covers:
 * - Concurrent PUT (2 days -> 10 days) vs POST /accept with optimistic-lock header:
 *   strictly one succeeds, and approved days always equal blocked planner days.
 * - Concurrent PUT (2 days -> 10 days) vs POST /accept without optimistic-lock header:
 *   row locking serializes the mutations so approved days always equal blocked planner days.
 * - Concurrent POST /accept vs POST /reject and POST /accept vs POST /accept:
 *   strictly one decision succeeds and planner unavailability rules are never duplicated.
 * - Approver spoofing on accept/reject and submitter spoofing on create:
 *   caller-supplied decidedByUserId / submittedByUserId are ignored; the signed-in user is stored.
 * - Control: editing an already approved leave request is refused with 400.
 */

export const integrationMeta = {
  dependsOnModules: ['staff', 'planner'],
}

const LEAVE_REQUESTS_PATH = '/api/staff/leave-requests'
const ACCEPT_PATH = '/api/staff/leave-requests/accept'
const REJECT_PATH = '/api/staff/leave-requests/reject'
const MEMBERS_PATH = '/api/staff/team-members'
const DAY_MS = 24 * 60 * 60 * 1000

type LeaveRequestRow = {
  id?: string
  status?: string
  start_date?: string
  startDate?: string
  end_date?: string
  endDate?: string
  updated_at?: string
  updatedAt?: string
  submitted_by_user_id?: string | null
  submittedByUserId?: string | null
  decided_by_user_id?: string | null
  decidedByUserId?: string | null
}

function uniqueFarFutureWindow(daysInitial = 2, daysExtended = 10): {
  startDate: string
  initialEndDate: string
  extendedEndDate: string
  allDayKeys: string[]
} {
  const year = 2250 + randomInt(0, 600)
  const month = 1 + randomInt(0, 12)
  const day = 1 + randomInt(0, 16)
  const base = new Date(Date.UTC(year, month - 1, day))
  const pad = (value: number) => String(value).padStart(2, '0')
  const toIsoDate = (date: Date) =>
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
  const toDayKey = (date: Date) =>
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`

  const initialEnd = new Date(base.getTime() + (daysInitial - 1) * DAY_MS)
  const extendedEnd = new Date(base.getTime() + (daysExtended - 1) * DAY_MS)
  const allDayKeys: string[] = []
  for (let offset = 0; offset < daysExtended; offset += 1) {
    allDayKeys.push(toDayKey(new Date(base.getTime() + offset * DAY_MS)))
  }

  return {
    startDate: toIsoDate(base),
    initialEndDate: toIsoDate(initialEnd),
    extendedEndDate: toIsoDate(extendedEnd),
    allDayKeys,
  }
}

function spanDays(startIso: string, endIso: string): number {
  const start = new Date(startIso)
  const end = new Date(endIso)
  const startUtc = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())
  const endUtc = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate())
  return Math.round((endUtc - startUtc) / DAY_MS) + 1
}

async function fetchLeaveRequest(
  request: APIRequestContext,
  token: string,
  id: string,
): Promise<LeaveRequestRow | undefined> {
  const response = await apiRequest(request, 'GET', `${LEAVE_REQUESTS_PATH}?ids=${encodeURIComponent(id)}`, {
    token,
  })
  expect(response.status(), 'GET /api/staff/leave-requests should return 200').toBe(200)
  const body = await readJsonSafe<{ items?: LeaveRequestRow[] }>(response)
  return (body?.items ?? []).find((row) => row.id === id)
}

async function countMemberUnavailabilityRules(memberId: string, dayKeys: string[]): Promise<number> {
  const patterns = dayKeys.map((dayKey) => `%DTSTART:${dayKey}T000000Z%`)
  return withClient(async (client) => {
    const result = await client.query<{ count: string }>(
      `select count(*)::text as count
         from planner_availability_rules
        where subject_type = 'member'
          and subject_id = $1
          and kind = 'unavailability'
          and deleted_at is null
          and rrule like any($2::text[])`,
      [memberId, patterns],
    )
    return Number(result.rows[0]?.count ?? 0)
  })
}

async function cleanupLeaveRequest(
  request: APIRequestContext,
  token: string,
  leaveRequestId: string | null,
  decisionUndoToken: string | null,
): Promise<void> {
  if (decisionUndoToken) {
    await undoByToken(request, token, decisionUndoToken).catch(() => undefined)
  }
  await deleteStaffEntityIfExists(request, token, LEAVE_REQUESTS_PATH, leaveRequestId)
}

test.describe('TC-STAFF-13960: leave-request row locking and session-derived actor attribution', () => {
  test('ignores spoofed decidedByUserId and submittedByUserId and stores the signed-in user', async ({ request }) => {
    test.setTimeout(60_000)
    const adminToken = await getAuthToken(request, 'admin')
    const employeeToken = await getAuthToken(request, 'employee')
    const { userId: adminUserId } = getTokenScope(adminToken)
    const { userId: employeeUserId } = getTokenScope(employeeToken)
    expect(adminUserId.length > 0, 'admin token must contain sub user id').toBeTruthy()
    expect(employeeUserId.length > 0 && employeeUserId !== adminUserId, 'employee token must identify another user').toBeTruthy()

    const spoofedUserId = employeeUserId
    const randomSpoofedUserId = randomUUID()
    let memberId: string | null = null
    let acceptRequestId: string | null = null
    let acceptUndoToken: string | null = null
    let rejectRequestId: string | null = null
    let rejectUndoToken: string | null = null

    try {
      memberId = await createStaffTeamMemberFixture(request, adminToken, {
        displayName: `QA TC-STAFF-13960 actor ${Date.now()}`,
      })

      // 1. Create with spoofed submittedByUserId, then accept with spoofed decidedByUserId.
      const windowA = uniqueFarFutureWindow(2, 10)
      const createA = await apiRequest(request, 'POST', LEAVE_REQUESTS_PATH, {
        token: adminToken,
        data: {
          memberId,
          startDate: windowA.startDate,
          endDate: windowA.initialEndDate,
          timezone: 'UTC',
          submittedByUserId: spoofedUserId,
        },
      })
      expect(createA.status(), 'create leave request A should return 201').toBe(201)
      acceptRequestId = (await readJsonSafe<{ id?: string }>(createA))?.id ?? null
      expect(acceptRequestId).toBeTruthy()

      const acceptRes = await apiRequest(request, 'POST', ACCEPT_PATH, {
        token: adminToken,
        data: {
          id: acceptRequestId,
          decisionComment: 'QA spoof test accept',
          decidedByUserId: spoofedUserId,
        },
      })
      expect(acceptRes.status(), 'accept with spoofed decidedByUserId should return 200').toBe(200)
      acceptUndoToken = extractOperation(acceptRes)?.undoToken ?? null

      const approvedRow = await fetchLeaveRequest(request, adminToken, acceptRequestId!)
      expect(approvedRow?.status).toBe('approved')
      expect(approvedRow?.submitted_by_user_id ?? approvedRow?.submittedByUserId).toBe(adminUserId)
      expect(approvedRow?.decided_by_user_id ?? approvedRow?.decidedByUserId).toBe(adminUserId)
      expect(approvedRow?.decided_by_user_id ?? approvedRow?.decidedByUserId).not.toBe(spoofedUserId)

      // Control: editing after approval must fail with 400 and leave dates/rules unchanged.
      const editAfterApproval = await apiRequest(request, 'PUT', LEAVE_REQUESTS_PATH, {
        token: adminToken,
        data: { id: acceptRequestId, endDate: windowA.extendedEndDate },
      })
      expect(editAfterApproval.status(), 'PUT after approval should return 400').toBe(400)
      expect(await countMemberUnavailabilityRules(memberId, windowA.allDayKeys)).toBe(2)

      // 2. Reject with spoofed decidedByUserId.
      const windowB = uniqueFarFutureWindow(2, 2)
      const createB = await apiRequest(request, 'POST', LEAVE_REQUESTS_PATH, {
        token: adminToken,
        data: {
          memberId,
          startDate: windowB.startDate,
          endDate: windowB.initialEndDate,
          timezone: 'UTC',
          submittedByUserId: spoofedUserId,
        },
      })
      expect(createB.status(), 'create leave request B should return 201').toBe(201)
      rejectRequestId = (await readJsonSafe<{ id?: string }>(createB))?.id ?? null
      expect(rejectRequestId).toBeTruthy()

      const rejectRes = await apiRequest(request, 'POST', REJECT_PATH, {
        token: adminToken,
        data: {
          id: rejectRequestId,
          decisionComment: 'QA spoof test reject',
          decidedByUserId: randomSpoofedUserId,
        },
      })
      expect(rejectRes.status(), 'reject with spoofed decidedByUserId should return 200').toBe(200)
      rejectUndoToken = extractOperation(rejectRes)?.undoToken ?? null

      const rejectedRow = await fetchLeaveRequest(request, adminToken, rejectRequestId!)
      expect(rejectedRow?.status).toBe('rejected')
      expect(rejectedRow?.submitted_by_user_id ?? rejectedRow?.submittedByUserId).toBe(adminUserId)
      expect(rejectedRow?.decided_by_user_id ?? rejectedRow?.decidedByUserId).toBe(adminUserId)
      expect(rejectedRow?.decided_by_user_id ?? rejectedRow?.decidedByUserId).not.toBe(randomSpoofedUserId)
    } finally {
      await cleanupLeaveRequest(request, adminToken, acceptRequestId, acceptUndoToken)
      await cleanupLeaveRequest(request, adminToken, rejectRequestId, rejectUndoToken)
      await deleteStaffEntityIfExists(request, adminToken, MEMBERS_PATH, memberId)
    }
  })

  test('concurrent edit vs accept with optimistic lock allows only one writer and keeps blocked days aligned', async ({ request }) => {
    test.setTimeout(90_000)
    const adminToken = await getAuthToken(request, 'admin')
    let memberId: string | null = null

    try {
      memberId = await createStaffTeamMemberFixture(request, adminToken, {
        displayName: `QA TC-STAFF-13960 lock-header ${Date.now()}`,
      })

      for (let round = 0; round < 5; round += 1) {
        const window = uniqueFarFutureWindow(2, 10)
        let leaveRequestId: string | null = null
        let acceptUndoToken: string | null = null

        try {
          const createRes = await apiRequest(request, 'POST', LEAVE_REQUESTS_PATH, {
            token: adminToken,
            data: {
              memberId,
              startDate: window.startDate,
              endDate: window.initialEndDate,
              timezone: 'UTC',
            },
          })
          expect(createRes.status()).toBe(201)
          leaveRequestId = (await readJsonSafe<{ id?: string }>(createRes))?.id ?? null
          expect(leaveRequestId).toBeTruthy()

          const initialRow = await fetchLeaveRequest(request, adminToken, leaveRequestId!)
          const expectedUpdatedAt = initialRow?.updated_at ?? initialRow?.updatedAt ?? ''
          expect(expectedUpdatedAt.length > 0).toBeTruthy()

          const lockHeaders = { [OPTIMISTIC_LOCK_HEADER_NAME]: expectedUpdatedAt }
          const [putRes, acceptRes] = await Promise.all([
            apiRequest(request, 'PUT', LEAVE_REQUESTS_PATH, {
              token: adminToken,
              headers: lockHeaders,
              data: { id: leaveRequestId, endDate: window.extendedEndDate },
            }),
            apiRequest(request, 'POST', ACCEPT_PATH, {
              token: adminToken,
              headers: lockHeaders,
              data: { id: leaveRequestId, decisionComment: `Round ${round}` },
            }),
          ])

          if (acceptRes.status() === 200) {
            acceptUndoToken = extractOperation(acceptRes)?.undoToken ?? null
          }

          const statuses = [putRes.status(), acceptRes.status()]
          const successes = statuses.filter((status) => status === 200)
          expect(successes, `round ${round}: strictly one concurrent request should succeed (got ${statuses.join(', ')})`).toHaveLength(1)

          const finalRow = await fetchLeaveRequest(request, adminToken, leaveRequestId!)
          const blockedDays = await countMemberUnavailabilityRules(memberId, window.allDayKeys)

          if (acceptRes.status() === 200) {
            expect([400, 409]).toContain(putRes.status())
            expect(finalRow?.status).toBe('approved')
            const approvedDays = spanDays(
              finalRow?.start_date ?? finalRow?.startDate ?? '',
              finalRow?.end_date ?? finalRow?.endDate ?? '',
            )
            expect(approvedDays).toBe(2)
            expect(blockedDays).toBe(2)
          } else {
            expect(putRes.status()).toBe(200)
            expect(acceptRes.status()).toBe(409)
            expect(finalRow?.status).toBe('pending')
            const pendingDays = spanDays(
              finalRow?.start_date ?? finalRow?.startDate ?? '',
              finalRow?.end_date ?? finalRow?.endDate ?? '',
            )
            expect(pendingDays).toBe(10)
            expect(blockedDays).toBe(0)
          }
        } finally {
          await cleanupLeaveRequest(request, adminToken, leaveRequestId, acceptUndoToken)
        }
      }
    } finally {
      await deleteStaffEntityIfExists(request, adminToken, MEMBERS_PATH, memberId)
    }
  })

  test('concurrent headerless edit vs accept and concurrent decisions serialize under row lock without split-brain', async ({ request }) => {
    test.setTimeout(90_000)
    const adminToken = await getAuthToken(request, 'admin')
    let memberId: string | null = null

    try {
      memberId = await createStaffTeamMemberFixture(request, adminToken, {
        displayName: `QA TC-STAFF-13960 row-lock ${Date.now()}`,
      })

      // 1. Headerless parallel PUT (2 -> 10 days) vs POST /accept: approved days must ALWAYS equal blocked days.
      for (let round = 0; round < 5; round += 1) {
        const window = uniqueFarFutureWindow(2, 10)
        let leaveRequestId: string | null = null
        let acceptUndoToken: string | null = null

        try {
          const createRes = await apiRequest(request, 'POST', LEAVE_REQUESTS_PATH, {
            token: adminToken,
            data: {
              memberId,
              startDate: window.startDate,
              endDate: window.initialEndDate,
              timezone: 'UTC',
            },
          })
          expect(createRes.status()).toBe(201)
          leaveRequestId = (await readJsonSafe<{ id?: string }>(createRes))?.id ?? null
          expect(leaveRequestId).toBeTruthy()

          const [putRes, acceptRes] = await Promise.all([
            apiRequest(request, 'PUT', LEAVE_REQUESTS_PATH, {
              token: adminToken,
              data: { id: leaveRequestId, endDate: window.extendedEndDate },
            }),
            apiRequest(request, 'POST', ACCEPT_PATH, {
              token: adminToken,
              data: { id: leaveRequestId, decisionComment: `Headerless round ${round}` },
            }),
          ])

          expect(acceptRes.status(), `round ${round}: accept should succeed`).toBe(200)
          acceptUndoToken = extractOperation(acceptRes)?.undoToken ?? null
          expect([200, 400]).toContain(putRes.status())

          const finalRow = await fetchLeaveRequest(request, adminToken, leaveRequestId!)
          expect(finalRow?.status).toBe('approved')
          const approvedDays = spanDays(
            finalRow?.start_date ?? finalRow?.startDate ?? '',
            finalRow?.end_date ?? finalRow?.endDate ?? '',
          )
          const blockedDays = await countMemberUnavailabilityRules(memberId, window.allDayKeys)

          // Core invariant: approved dates NEVER diverge from blocked planner days.
          expect(blockedDays, `round ${round}: blocked planner days must equal approved days`).toBe(approvedDays)
          if (putRes.status() === 400) {
            expect(approvedDays).toBe(2)
          } else {
            expect(approvedDays).toBe(10)
          }
        } finally {
          await cleanupLeaveRequest(request, adminToken, leaveRequestId, acceptUndoToken)
        }
      }

      // 2. Concurrent accept vs reject: strictly one succeeds.
      {
        const window = uniqueFarFutureWindow(2, 2)
        let leaveRequestId: string | null = null
        let decisionUndoToken: string | null = null

        try {
          const createRes = await apiRequest(request, 'POST', LEAVE_REQUESTS_PATH, {
            token: adminToken,
            data: {
              memberId,
              startDate: window.startDate,
              endDate: window.initialEndDate,
              timezone: 'UTC',
            },
          })
          expect(createRes.status()).toBe(201)
          leaveRequestId = (await readJsonSafe<{ id?: string }>(createRes))?.id ?? null
          expect(leaveRequestId).toBeTruthy()

          const [acceptRes, rejectRes] = await Promise.all([
            apiRequest(request, 'POST', ACCEPT_PATH, {
              token: adminToken,
              data: { id: leaveRequestId, decisionComment: 'Race accept' },
            }),
            apiRequest(request, 'POST', REJECT_PATH, {
              token: adminToken,
              data: { id: leaveRequestId, decisionComment: 'Race reject' },
            }),
          ])

          if (acceptRes.status() === 200) {
            decisionUndoToken = extractOperation(acceptRes)?.undoToken ?? null
          } else if (rejectRes.status() === 200) {
            decisionUndoToken = extractOperation(rejectRes)?.undoToken ?? null
          }

          const sortedStatuses = [acceptRes.status(), rejectRes.status()].sort()
          expect(sortedStatuses).toEqual([200, 400])

          const finalRow = await fetchLeaveRequest(request, adminToken, leaveRequestId!)
          const blockedDays = await countMemberUnavailabilityRules(memberId, window.allDayKeys)
          if (acceptRes.status() === 200) {
            expect(finalRow?.status).toBe('approved')
            expect(blockedDays).toBe(2)
          } else {
            expect(finalRow?.status).toBe('rejected')
            expect(blockedDays).toBe(0)
          }
        } finally {
          await cleanupLeaveRequest(request, adminToken, leaveRequestId, decisionUndoToken)
        }
      }

      // 3. Concurrent double accept: strictly one succeeds and planner rules are created once.
      {
        const window = uniqueFarFutureWindow(2, 2)
        let leaveRequestId: string | null = null
        let acceptUndoToken: string | null = null

        try {
          const createRes = await apiRequest(request, 'POST', LEAVE_REQUESTS_PATH, {
            token: adminToken,
            data: {
              memberId,
              startDate: window.startDate,
              endDate: window.initialEndDate,
              timezone: 'UTC',
            },
          })
          expect(createRes.status()).toBe(201)
          leaveRequestId = (await readJsonSafe<{ id?: string }>(createRes))?.id ?? null
          expect(leaveRequestId).toBeTruthy()

          const [firstRes, secondRes] = await Promise.all([
            apiRequest(request, 'POST', ACCEPT_PATH, {
              token: adminToken,
              data: { id: leaveRequestId, decisionComment: 'First accept' },
            }),
            apiRequest(request, 'POST', ACCEPT_PATH, {
              token: adminToken,
              data: { id: leaveRequestId, decisionComment: 'Second accept' },
            }),
          ])

          if (firstRes.status() === 200) {
            acceptUndoToken = extractOperation(firstRes)?.undoToken ?? null
          } else if (secondRes.status() === 200) {
            acceptUndoToken = extractOperation(secondRes)?.undoToken ?? null
          }

          const sortedStatuses = [firstRes.status(), secondRes.status()].sort()
          expect(sortedStatuses).toEqual([200, 400])
          expect(await countMemberUnavailabilityRules(memberId, window.allDayKeys)).toBe(2)
        } finally {
          await cleanupLeaveRequest(request, adminToken, leaveRequestId, acceptUndoToken)
        }
      }
    } finally {
      await deleteStaffEntityIfExists(request, adminToken, MEMBERS_PATH, memberId)
    }
  })
})
