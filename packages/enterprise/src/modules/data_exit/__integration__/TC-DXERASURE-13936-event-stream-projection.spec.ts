import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createExportOrganization, createScopedUser, getRunDetail, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'events', 'audit_logs'],
}

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const EVENTS_STREAM_PATH = '/api/events/stream'

type SseEventFrame = {
  id?: string
  payload?: Record<string, unknown>
  timestamp?: number
  organizationId?: string
}

type StaffEventStream = {
  events: SseEventFrame[]
  close: () => Promise<void>
}

async function openStaffEventStream(token: string): Promise<StaffEventStream> {
  const controller = new AbortController()
  const response = await fetch(new URL(EVENTS_STREAM_PATH, BASE_URL).toString(), {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'text/event-stream',
    },
    signal: controller.signal,
  })
  expect(response.status, 'authenticated staff user can open the DOM event stream').toBe(200)
  expect(response.headers.get('content-type') ?? '').toContain('text/event-stream')

  const events: SseEventFrame[] = []
  let connected = false
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()

  const pump = (async () => {
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      const frames = buffer.split('\n\n')
      buffer = frames.pop() ?? ''
      for (const frame of frames) {
        if (frame.startsWith(': connected')) connected = true
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice(6))
          .join('\n')
        if (!data || data === ':heartbeat') continue
        try {
          events.push(JSON.parse(data) as SseEventFrame)
        } catch {
          continue
        }
      }
    }
  })().catch(() => undefined)

  await expect
    .poll(() => connected, { timeout: 15_000, message: 'staff SSE stream flushes its connected comment' })
    .toBe(true)

  return {
    events,
    close: async () => {
      controller.abort()
      await reader.cancel().catch(() => undefined)
      await pump
    },
  }
}

test('TC-DXERASURE-13936: staff SSE stream receives only safe erasure status and counts without subject ids or certificate hash', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []
  let stream: StaffEventStream | null = null

  try {
    const org = await createExportOrganization(request, superToken)
    cleanup.unshift(org.remove)

    // Staff user in the same organization with zero data_exit permissions.
    const unprivilegedToken = await createScopedUser(request, superToken, org, [], cleanup)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const email = `erase.sse.${suffix}@example.com`

    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        firstName: 'Marek',
        lastName: 'Kowalski',
        displayName: `Marek Kowalski ${suffix}`,
        primaryEmail: email,
      },
    })
    expect(personRes.status()).toBe(201)
    const personId = ((await readJsonSafe<{ id?: string }>(personRes))?.id ?? '') as string
    expect(personId).toBeTruthy()

    // Step 1: Non-privileged staff user opens GET /api/events/stream before erasure runs.
    stream = await openStaffEventStream(unprivilegedToken)

    // Step 2: Superadmin previews and executes a subject erasure.
    const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token: superToken,
      data: {
        organizationId: org.id,
        mode: 'anonymize',
        target: {
          subjects: [{ kind: 'customers:person', id: personId }],
          verifiedIdentifiers: [{ kind: 'email', value: email }],
        },
      },
    })
    expect(previewRes.status()).toBe(200)
    const preview = await readJsonSafe<{
      canApply: boolean
      planHash: string
      confirmationPhrase: string
    }>(previewRes)
    expect(preview?.canApply).toBe(true)

    const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token: superToken,
      data: {
        organizationId: org.id,
        mode: 'anonymize',
        target: {
          subjects: [{ kind: 'customers:person', id: personId }],
          verifiedIdentifiers: [{ kind: 'email', value: email }],
        },
        planHash: preview!.planHash,
        confirmationText: preview!.confirmationPhrase,
        reasonCode: 'dsr_art17_request',
        ticketRef: `DSR-SSE-${suffix}`,
      },
    })
    expect(submitRes.status()).toBe(202)
    const { runId } = (await readJsonSafe<{ runId: string }>(submitRes))!
    expect(runId).toBeTruthy()

    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from data_exit_run_items where run_id = $1', [runId])
        const removed = await c.query<{ progress_job_id: string | null }>(
          'delete from data_exit_runs where id = $1 returning progress_job_id',
          [runId],
        )
        const progressJobId = removed.rows[0]?.progress_job_id
        if (progressJobId) {
          await c.query('delete from progress_jobs where id = $1', [progressJobId])
        }
      }),
    )

    // Step 3 (Control): Non-privileged staff user gets 403 on GET /api/data_exit/runs/{id}.
    const forbiddenDetail = await getRunDetail(request, unprivilegedToken, runId)
    expect(forbiddenDetail.status).toBe(403)

    await drainIntegrationQueue('data-exit-run')

    const superDetail = await getRunDetail(request, superToken, runId)
    expect(superDetail.status).toBe(200)
    expect(superDetail.body?.run.status).toBe('completed')

    // Re-verify control after completion: non-privileged staff still gets 403 on run detail and certificate.
    expect((await getRunDetail(request, unprivilegedToken, runId)).status).toBe(403)
    const forbiddenCertRes = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/certificate`, {
      token: unprivilegedToken,
    })
    expect(forbiddenCertRes.status()).toBe(403)

    const certRes = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/certificate`, {
      token: superToken,
    })
    expect(certRes.status()).toBe(200)
    const certHash = certRes.headers()['x-certificate-sha256']
    expect(certHash).toMatch(/^[0-9a-f]{64}$/)

    // Wait for the projected completion event on the non-privileged staff user's SSE stream.
    let completedFrame: SseEventFrame | undefined
    await expect
      .poll(
        () => {
          completedFrame = stream?.events.find(
            (event) =>
              event.id === 'data_exit.subject_erasure.completed' && event.payload?.runId === runId,
          )
          return Boolean(completedFrame)
        },
        {
          timeout: 15_000,
          message: 'staff SSE stream receives projected data_exit.subject_erasure.completed event',
        },
      )
      .toBe(true)

    const payload = completedFrame!.payload ?? {}
    expect(payload).toEqual({
      runId,
      status: 'completed',
      deleted: expect.any(Number),
      anonymized: expect.any(Number),
      retained: expect.any(Number),
      tenantId: org.tenantId,
      organizationId: org.id,
    })
    expect(Number(payload.anonymized)).toBeGreaterThanOrEqual(1)
    expect(payload).not.toHaveProperty('subjects')
    expect(payload).not.toHaveProperty('certificateSha256')
    expect(payload).not.toHaveProperty('mode')
    expect(payload).not.toHaveProperty('policy')

    // Verify no event delivered on the stream for this run leaked subject id, email, certificate hash, or requester id.
    const runFrames = stream.events.filter((event) => event.payload?.runId === runId)
    expect(runFrames.length).toBeGreaterThanOrEqual(1)
    const serialized = JSON.stringify(runFrames)
    expect(serialized).not.toContain(personId)
    expect(serialized).not.toContain(email)
    expect(serialized).not.toContain(certHash)
    for (const frame of runFrames) {
      expect(frame.payload).not.toHaveProperty('subjects')
      expect(frame.payload).not.toHaveProperty('certificateSha256')
      expect(frame.payload).not.toHaveProperty('requestedByUserId')
    }
  } finally {
    if (stream) await stream.close()
    await removeFixtures(cleanup)
  }
})
