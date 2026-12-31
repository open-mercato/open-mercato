import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  CROSS_PROCESS_EVENT_INSTANCE_ID,
  registerCrossProcessEventListener,
  registerGlobalEventTap,
} from '@open-mercato/events/bus'
import { mapExampleScopeError, resolveExampleRequestScope } from '../_orgScope'
import { exampleTag } from '../openapi'

type CapturedEvent = {
  event: string
  payload: Record<string, unknown>
  capturedAt: string
}

const CAPTURED_EVENTS_KEY = '__exampleCapturedQaEvents__'
const CAPTURE_TAP_KEY = '__exampleCapturedQaEventsTap__'
const MAX_CAPTURED_EVENTS = 200
const QA_EVENTS_FILE_ENV = 'OM_QA_EVENTS_FILE'

const querySchema = z.object({
  event: z.string().trim().optional(),
  prefix: z.string().trim().optional(),
})

function isQaEventCaptureEnabled(): boolean {
  return parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false)
}

function getCapturedEventsStore(): CapturedEvent[] {
  const globalScope = globalThis as Record<string, unknown>
  const existing = globalScope[CAPTURED_EVENTS_KEY]
  if (Array.isArray(existing)) {
    return existing as CapturedEvent[]
  }
  const created: CapturedEvent[] = []
  globalScope[CAPTURED_EVENTS_KEY] = created
  return created
}

function getCapturedEventsFilePath(): string {
  const configured = process.env[QA_EVENTS_FILE_ENV]?.trim()
  return configured || path.join(process.cwd(), '.mercato', 'qa-events.jsonl')
}

function readPersistedEvents(): CapturedEvent[] {
  try {
    const filePath = getCapturedEventsFilePath()
    if (!fs.existsSync(filePath)) return []
    return fs.readFileSync(filePath, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as CapturedEvent]
        } catch {
          return []
        }
      })
      .slice(-MAX_CAPTURED_EVENTS)
  } catch {
    return []
  }
}

function appendPersistedEvent(event: CapturedEvent): void {
  try {
    const filePath = getCapturedEventsFilePath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.appendFileSync(filePath, `${JSON.stringify(event)}\n`, 'utf8')
  } catch {
    // QA capture must never break the event bus.
  }
}

function replacePersistedEvents(events: CapturedEvent[]): void {
  try {
    const filePath = getCapturedEventsFilePath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const serialized = events
      .slice(-MAX_CAPTURED_EVENTS)
      .map((event) => JSON.stringify(event))
      .join('\n')
    fs.writeFileSync(filePath, serialized ? `${serialized}\n` : '', 'utf8')
  } catch {
    // QA cleanup is best-effort.
  }
}

function captureEvent(event: string, payload: unknown): void {
  if (!isQaEventCaptureEnabled()) return

  const normalizedPayload = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : {}
  const capturedEvent = {
    event,
    payload: normalizedPayload,
    capturedAt: new Date().toISOString(),
  }
  const store = getCapturedEventsStore()
  store.push(capturedEvent)
  if (store.length > MAX_CAPTURED_EVENTS) {
    store.splice(0, store.length - MAX_CAPTURED_EVENTS)
  }
  appendPersistedEvent(capturedEvent)
}

function ensureCaptureTap(): void {
  const globalScope = globalThis as Record<string, unknown>
  if (globalScope[CAPTURE_TAP_KEY] === true) return
  globalScope[CAPTURE_TAP_KEY] = true

  registerGlobalEventTap((event, payload) => {
    captureEvent(event, payload)
  })

  registerCrossProcessEventListener((envelope) => {
    if (envelope.originInstanceId === CROSS_PROCESS_EVENT_INSTANCE_ID) return
    captureEvent(envelope.event, envelope.payload)
  })
}

type QaEventsScope = {
  tenantId: string
  organizationId: string
}

function matchesScope(event: CapturedEvent, scope: QaEventsScope) {
  const tenantId = typeof event.payload.tenantId === 'string' ? event.payload.tenantId : null
  if (!tenantId || tenantId !== scope.tenantId) return false
  const organizationId = typeof event.payload.organizationId === 'string' ? event.payload.organizationId : null
  return !organizationId || organizationId === scope.organizationId
}

async function resolveQaEventsScope(
  request: Request,
): Promise<{ ok: true; scope: QaEventsScope } | { ok: false; response: Response }> {
  const auth = await getAuthFromRequest(request)
  if (!auth?.sub || !auth.tenantId) {
    return { ok: false, response: Response.json({ error: 'Unauthorized' }, { status: 401 }) }
  }
  const container = await createRequestContainer()
  try {
    const resolved = await resolveExampleRequestScope({
      container,
      auth,
      request,
      allowAllOrganizations: false,
    })
    if (!resolved.organizationId) {
      return { ok: false, response: Response.json({ error: 'Forbidden' }, { status: 403 }) }
    }
    return {
      ok: true,
      scope: {
        tenantId: resolved.tenantId,
        organizationId: resolved.organizationId,
      },
    }
  } catch (error) {
    const scopeResponse = await mapExampleScopeError(error)
    if (scopeResponse) return { ok: false, response: scopeResponse }
    throw error
  }
}

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['example.view'] },
  DELETE: { requireAuth: true, requireFeatures: ['example.view'] },
}

export async function GET(request: Request) {
  if (!isQaEventCaptureEnabled()) return new Response(null, { status: 404 })

  const resolved = await resolveQaEventsScope(request)
  if (!resolved.ok) return resolved.response
  ensureCaptureTap()

  const url = new URL(request.url)
  const query = querySchema.parse({
    event: url.searchParams.get('event') ?? undefined,
    prefix: url.searchParams.get('prefix') ?? undefined,
  })

  const items = readPersistedEvents().filter((event) => {
    if (!matchesScope(event, resolved.scope)) return false
    if (query.event && event.event !== query.event) return false
    if (query.prefix && !event.event.startsWith(query.prefix)) return false
    return true
  })

  return Response.json({ items })
}

export async function DELETE(request: Request) {
  if (!isQaEventCaptureEnabled()) return new Response(null, { status: 404 })

  const resolved = await resolveQaEventsScope(request)
  if (!resolved.ok) return resolved.response
  ensureCaptureTap()

  const store = getCapturedEventsStore()
  for (let index = store.length - 1; index >= 0; index -= 1) {
    if (matchesScope(store[index], resolved.scope)) {
      store.splice(index, 1)
    }
  }
  replacePersistedEvents(readPersistedEvents().filter((event) => !matchesScope(event, resolved.scope)))

  return Response.json({ ok: true })
}

export const openApi: OpenApiRouteDoc = {
  tag: exampleTag,
  methods: {
    GET: {
      summary: 'List QA-captured server events for the current tenant scope',
      tags: [exampleTag],
      errors: [
        { status: 401, description: 'Authentication required' },
        { status: 403, description: 'Organization scope forbidden' },
        { status: 404, description: 'Not an integration-test runtime' },
        { status: 422, description: 'Selected organization is no longer available' },
      ],
      responses: [
        {
          status: 200,
          description: 'Captured events',
          schema: z.object({
            items: z.array(z.object({
              event: z.string(),
              payload: z.record(z.string(), z.unknown()),
              capturedAt: z.string(),
            })),
          }),
        },
      ],
    },
    DELETE: {
      summary: 'Clear QA-captured server events for the current tenant scope',
      tags: [exampleTag],
      errors: [
        { status: 401, description: 'Authentication required' },
        { status: 403, description: 'Organization scope forbidden' },
        { status: 404, description: 'Not an integration-test runtime' },
        { status: 422, description: 'Selected organization is no longer available' },
      ],
      responses: [
        {
          status: 200,
          description: 'Captured events cleared',
          schema: z.object({ ok: z.literal(true) }),
        },
      ],
    },
  },
}
