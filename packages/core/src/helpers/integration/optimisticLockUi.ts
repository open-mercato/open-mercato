import { expect, type APIRequestContext, type Page } from '@playwright/test'
import {
  OPTIMISTIC_LOCK_HEADER_NAME,
  OPTIMISTIC_LOCK_CONFLICT_CODE,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

/**
 * Shared helpers for the browser-driven optimistic-lock specs
 * (`TC-LOCK-OSS-014..046`). They make the conflict deterministic without two
 * real tabs or sleeps: the spec loads an edit page in the browser (the form
 * captures the record's `updated_at`), then advances `updated_at` out-of-band
 * via a header-less API PUT (additive path, always succeeds), and finally edits
 * + saves in the browser so the now-stale header triggers the 409 → conflict bar.
 *
 * See `packages/core/src/modules/sales/__integration__/__concurrent_edit_pattern.md`
 * and the conflict bar component
 * `packages/ui/src/backend/conflicts/RecordConflictBanner.tsx`
 * (`data-testid="record-conflict-banner"`).
 */

const BASE_URL = process.env.BASE_URL?.trim() || ''

export function resolveApiUrl(path: string): string {
  return BASE_URL ? `${BASE_URL}${path}` : path
}

export const CONFLICT_BANNER_TESTID = 'record-conflict-banner'

/**
 * The enterprise `record_locks` module (enabled in CI via
 * `OM_ENABLE_ENTERPRISE_MODULES=true`) supersedes the OSS banner with a richer
 * "Conflict detected" resolution dialog. Both are valid surfaces for "the stale
 * write was refused": on a CrudForm edit page either one can win depending on
 * whether the record_locks incoming-changes SSE (fired by the out-of-band bump)
 * is processed before the browser's stale save reaches the server. Asserting one
 * fixed surface is therefore racy; we wait for whichever conflict surface appears.
 * (List-delete / non-form flows have no record_locks lock and only ever surface
 * the OSS banner, so matching either surface is safe there too.)
 */
export const CONFLICT_DIALOG_TESTID = 'record-lock-conflict-dialog'

function authHeaders(token: string, lockValue?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  }
  if (lockValue !== undefined) headers[OPTIMISTIC_LOCK_HEADER_NAME] = lockValue
  return headers
}

/**
 * Read a record's current `updated_at` from a list-shaped CRUD GET
 * (`GET <basePath>?id=<id>` → `items[0].updated_at`), normalized to ISO.
 * Works for the `makeCrudRoute` list responses (snake or camel case).
 */
export async function readUpdatedAt(
  request: APIRequestContext,
  token: string,
  basePath: string,
  id: string,
  idParam = 'id',
): Promise<string> {
  const response = await request.fetch(
    resolveApiUrl(`${basePath}?${idParam}=${encodeURIComponent(id)}`),
    { method: 'GET', headers: authHeaders(token) },
  )
  expect(response.status(), `GET ${basePath}?${idParam}=... should be 200`).toBe(200)
  const body = (await response.json()) as
    | { items?: Array<Record<string, unknown>> }
    | Record<string, unknown>
  const item = Array.isArray((body as { items?: unknown[] }).items)
    ? (body as { items: Array<Record<string, unknown>> }).items[0]
    : (body as Record<string, unknown>)
  expect(item, `response should include the record for id=${id}`).toBeTruthy()
  const raw = (item?.updated_at ?? item?.updatedAt) as string | undefined
  expect(typeof raw, `record should expose updated_at, got ${String(raw)}`).toBe('string')
  const ms = Date.parse(raw as string)
  expect(Number.isFinite(ms), `updated_at should parse, got ${String(raw)}`).toBe(true)
  return new Date(ms).toISOString()
}

/**
 * Advance a record's `updated_at` out-of-band so the browser's loaded form now
 * holds a stale token. Uses a **header-less** PUT (the strictly-additive path
 * always succeeds and bumps `updated_at`). Returns the new ISO `updated_at`.
 */
export async function bumpRecordViaApi(
  request: APIRequestContext,
  token: string,
  basePath: string,
  putBody: Record<string, unknown>,
  opts: { idParam?: string; method?: 'PUT' | 'PATCH' } = {},
): Promise<string | null> {
  const response = await request.fetch(resolveApiUrl(basePath), {
    method: opts.method ?? 'PUT',
    headers: authHeaders(token),
    data: putBody,
  })
  expect(
    response.status(),
    `out-of-band ${opts.method ?? 'PUT'} ${basePath} should succeed (additive path), got ${response.status()}`,
  ).toBeLessThan(300)
  const id = putBody[opts.idParam ?? 'id']
  if (typeof id === 'string') {
    try {
      return await readUpdatedAt(request, token, basePath, id, opts.idParam)
    } catch {
      return null
    }
  }
  return null
}

/** Direct API helpers to assert the 409 contract body (used by the negative/UX specs). */
export async function putWithLock(
  request: APIRequestContext,
  token: string,
  basePath: string,
  body: Record<string, unknown>,
  lockValue: string,
) {
  return request.fetch(resolveApiUrl(basePath), {
    method: 'PUT',
    headers: authHeaders(token, lockValue),
    data: body,
  })
}

export async function expectConflictBody(response: { status(): number; json(): Promise<unknown> }) {
  expect(response.status(), 'stale write should be 409').toBe(409)
  const body = (await response.json()) as { code?: string; currentUpdatedAt?: string; expectedUpdatedAt?: string }
  expect(body.code, 'body.code should be the optimistic-lock conflict code').toBe(OPTIMISTIC_LOCK_CONFLICT_CODE)
  return body
}

const RECORD_LOCKS_SETTINGS_PATH = '/api/record_locks/settings'

/**
 * Switch the enterprise `record_locks` module off (the setting is instance-wide) so a
 * spec that must assert the OSS `record-conflict-banner` (layout, placement,
 * hit-testing) cannot have it superseded by the record_locks "Conflict detected"
 * dialog. With `OM_ENABLE_ENTERPRISE_MODULES=true` the dialog can win in two
 * timing-dependent ways: the incoming-changes SSE fired by the out-of-band
 * `bumpRecordViaApi` re-validates the open form and opens it, or the widget's
 * pre-save validation (`/api/record_locks/validate`) answers `record_lock_conflict`
 * before the stale PUT ever reaches the OSS optimistic-lock floor. Dismissing it with
 * "Keep editing" and re-saving does not help because the pending conflict keeps
 * rejecting the save, so the deterministic option is to turn locking off for the
 * duration of the spec (the OSS floor still returns the 409 that drives the banner).
 *
 * Call it BEFORE the page that is under test is loaded, with a token that holds
 * `record_locks.manage` (superadmin), and always await the returned restore function
 * in a `finally`: the setting is global to the instance, so it is only safe because
 * the suite runs with one Playwright worker and every caller restores it.
 * Resolves to a no-op when the module is absent (OSS-only runs answer 404).
 */
export async function disableRecordLocksForTest(
  request: APIRequestContext,
  token: string,
): Promise<() => Promise<void>> {
  const noop = async () => undefined
  const readSettings = async (): Promise<Record<string, unknown> | null> => {
    const response = await request.fetch(resolveApiUrl(RECORD_LOCKS_SETTINGS_PATH), {
      method: 'GET',
      headers: authHeaders(token),
    })
    if (response.status() === 404) return null
    expect(response.status(), `GET ${RECORD_LOCKS_SETTINGS_PATH} should be 200`).toBe(200)
    const body = (await response.json()) as { settings?: Record<string, unknown> }
    expect(body.settings, 'record_locks settings should be returned').toBeTruthy()
    return body.settings ?? null
  }
  const writeSettings = async (settings: Record<string, unknown>) => {
    const response = await request.fetch(resolveApiUrl(RECORD_LOCKS_SETTINGS_PATH), {
      method: 'POST',
      headers: authHeaders(token),
      data: settings,
    })
    expect(response.status(), `POST ${RECORD_LOCKS_SETTINGS_PATH} should be 200`).toBe(200)
  }

  const previous = await readSettings()
  if (!previous || previous.enabled === false) return noop

  await writeSettings({ ...previous, enabled: false })
  const applied = await readSettings()
  if (applied?.enabled !== false) {
    await writeSettings(previous)
  }
  expect(applied?.enabled, 'record_locks should read back as disabled before the page under test loads').toBe(false)
  return () => writeSettings(previous)
}

/**
 * Assert a stale save was refused and surfaced as a conflict. Matches EITHER the
 * OSS `record-conflict-banner` OR the enterprise record_locks "Conflict detected"
 * dialog — see `CONFLICT_DIALOG_TESTID` for why both are valid and why pinning one
 * is racy when enterprise modules are enabled.
 */
export async function expectConflictBanner(
  page: Page,
  options?: { timeout?: number },
): Promise<void> {
  const conflictSurface = page
    .getByTestId(CONFLICT_BANNER_TESTID)
    .or(page.getByTestId(CONFLICT_DIALOG_TESTID))
  await expect(
    conflictSurface.first(),
    'a conflict surface (OSS bar or record_locks dialog) should appear after a stale save',
  ).toBeVisible({ timeout: options?.timeout ?? 10_000 })
}

/** Assert no conflict surface is present (a clean single-tab save must not 409). */
export async function expectNoConflictBanner(page: Page): Promise<void> {
  await expect(
    page.getByTestId(CONFLICT_BANNER_TESTID),
    'a clean save must not surface a false-positive conflict bar',
  ).toHaveCount(0)
  await expect(
    page.getByTestId(CONFLICT_DIALOG_TESTID),
    'a clean save must not surface a false-positive conflict dialog',
  ).toHaveCount(0)
}

/** Click the conflict bar's Refresh button. */
export async function clickConflictRefresh(page: Page): Promise<void> {
  await page.getByTestId(CONFLICT_BANNER_TESTID).getByRole('button', { name: /refresh/i }).click()
}

/** Dismiss the conflict bar via its close (X) button. */
export async function dismissConflictBanner(page: Page): Promise<void> {
  await page.getByTestId(CONFLICT_BANNER_TESTID).getByRole('button', { name: /dismiss/i }).click()
}
