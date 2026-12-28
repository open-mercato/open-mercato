"use client"

/* eslint-disable om-ds/require-loading-state -- Runtime clients return promises; FormRunner owns their loading presentation. */

import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import type {
  RunnerActiveFormResponse,
  RunnerActor,
  RunnerErrorCode,
  RunnerFieldDescriptor,
  RunnerFileAttachmentRef,
  RunnerLoadError,
  RunnerRevision,
  RunnerSaveResult,
  RunnerSchema,
  RunnerSubmission,
  RunnerSubmissionView,
} from '../types'

/**
 * Transport abstraction shared by `useFormRunner`. The hook performs six
 * network operations; each runtime client implements them against a concrete
 * backend (authenticated portal endpoints or the public token endpoints) while
 * the hook keeps all stage / conflict / autosave logic transport-agnostic.
 *
 * `save` / `submit` expose the raw HTTP status so the hook can branch on a 409
 * conflict exactly as it did when it called `apiCall` inline.
 */
export type RuntimeSaveBody = {
  base_revision_id: string
  patch: Record<string, unknown>
  change_summary?: string | null
}

export type RuntimeSubmitBody = {
  base_revision_id: string
  submit_metadata?: Record<string, unknown> | null
}

export type RuntimeStartedState = {
  submission: RunnerSubmission
  revision: RunnerRevision
  decodedData: Record<string, unknown>
  actors: RunnerActor[]
}

export interface RuntimeClient {
  loadActiveSchema(): Promise<RunnerActiveFormResponse>
  loadResumeCandidates(formId?: string): Promise<RunnerSubmission[]>
  loadSubmissionDetail(submissionId: string, resumeFormId?: string): Promise<RuntimeStartedState>
  startSubmission(): Promise<RuntimeStartedState>
  save(
    submissionId: string,
    body: RuntimeSaveBody,
  ): Promise<{ status: number; result: RunnerSaveResult | null }>
  submit(
    submissionId: string,
    body: RuntimeSubmitBody,
  ): Promise<{ status: number; result: { submission: RunnerSubmission } | null }>
  /**
   * Uploads a file for a `file`-typed field. The client picks the correct
   * endpoint + auth model (authenticated portal vs anonymous token). Throws a
   * `RunnerLoadError` on failure.
   */
  uploadAttachment(
    submissionId: string,
    fieldKey: string,
    file: File,
  ): Promise<RunnerFileAttachmentRef>
  /**
   * Soft-removes a previously uploaded attachment on an editable submission so
   * single-file fields can be replaced and active attachment slots freed.
   * Throws a `RunnerLoadError` on failure.
   */
  deleteAttachment?(
    submissionId: string,
    attachmentId: string,
  ): Promise<void>
  /** Returns a URL the participant can open to download their own upload. */
  attachmentDownloadUrl(submissionId: string, attachmentId: string): string
  /**
   * Triggers a browser download of the submission's signed-PDF snapshot. The
   * client picks the correct endpoint + auth model (cookie-auth portal vs
   * anonymous bearer token). Resolves once the download has been initiated;
   * throws a `RunnerLoadError` when the snapshot cannot be fetched.
   */
  downloadPdf(submissionId: string): Promise<void>
}

/**
 * Fetches the snapshot bytes (optionally with a bearer token), then triggers a
 * client-side blob download. Shared by both runtime clients. No-ops outside the
 * browser (SSR safety).
 */
async function triggerPdfDownload(url: string, headers?: Record<string, string>): Promise<void> {
  if (typeof window === 'undefined') return
  const response = await fetch(url, { headers, credentials: 'include' })
  if (!response.ok) {
    if (response.status === 401) throw makeError('UNAUTHORIZED', 'Your session for this form has expired.')
    if (response.status === 404) throw makeError('NOT_FOUND', 'The PDF copy is not ready yet.')
    throw makeError('UNKNOWN', `Could not download the PDF (status ${response.status}).`)
  }
  const blob = await response.blob()
  const objectUrl = window.URL.createObjectURL(blob)
  const anchor = window.document.createElement('a')
  anchor.href = objectUrl
  anchor.download = readFilename(response) ?? 'submission.pdf'
  window.document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.URL.revokeObjectURL(objectUrl)
}

function readFilename(response: Response): string | null {
  const disposition = response.headers.get('content-disposition')
  if (!disposition) return null
  const match = /filename="?([^"]+)"?/i.exec(disposition)
  return match ? match[1] : null
}

function makeError(code: RunnerErrorCode, message: string, serverCode?: string): RunnerLoadError {
  return serverCode ? { code, message, serverCode } : { code, message }
}

function viewToStarted(view: RunnerSubmissionView): RuntimeStartedState {
  return {
    submission: view.submission,
    revision: view.revision,
    decodedData: view.decoded_data ?? {},
    actors: view.actors ?? [],
  }
}

// ============================================================================
// Authenticated client (default) — customer portal session.
// ============================================================================

export type CreateAuthRuntimeClientArgs = {
  formKey: string
  subjectType: string
  subjectId: string
}

export function createAuthRuntimeClient(args: CreateAuthRuntimeClientArgs): RuntimeClient {
  const { formKey, subjectType, subjectId } = args

  async function loadActiveSchema(): Promise<RunnerActiveFormResponse> {
    const response = await apiCall<RunnerActiveFormResponse>(
      `/api/forms/by-key/${encodeURIComponent(formKey)}/active`,
    )
    if (response.status === 401) {
      throw makeError('UNAUTHORIZED', 'You need to be signed in to fill this form.')
    }
    if (response.status === 404) {
      throw makeError('NOT_FOUND', 'We couldn\'t find that form.')
    }
    if (response.status === 422) {
      throw makeError('NO_PUBLISHED_VERSION', 'This form has no published version yet.')
    }
    if (!response.ok || !response.result) {
      throw makeError('UNKNOWN', `Failed to load form (status ${response.status}).`)
    }
    return response.result
  }

  function matchesResumeSubject(submission: RunnerSubmission): boolean {
    return submission.subjectType === subjectType
      && submission.subjectId.toLowerCase() === subjectId.toLowerCase()
      && (submission.status === 'draft' || submission.status === 'reopened')
  }

  return {
    loadActiveSchema,

    async loadResumeCandidates(formId) {
      const scopedFormId = formId ?? (await loadActiveSchema()).form.id
      const response = await apiCall<{ items: RunnerSubmission[] }>(
        `/api/forms/form-submissions/by-subject/${encodeURIComponent(subjectType)}/${encodeURIComponent(subjectId)}?resume_form_id=${encodeURIComponent(scopedFormId)}`,
      )
      if (!response.ok || !response.result) return []
      return response.result.items.filter(matchesResumeSubject)
    },

    async loadSubmissionDetail(submissionId, resumeFormId) {
      const response = await apiCall<RunnerSubmissionView & { formId?: string }>(
        `/api/forms/form-submissions/${encodeURIComponent(submissionId)}`,
      )
      if (response.status === 404) {
        throw makeError('NOT_FOUND', 'Submission not found.')
      }
      if (!response.ok || !response.result) {
        throw makeError('UNKNOWN', `Failed to load submission (status ${response.status}).`)
      }
      if (resumeFormId && (response.result.formId !== resumeFormId || !matchesResumeSubject(response.result.submission))) {
        throw makeError('NOT_FOUND', 'Submission not found.')
      }
      return viewToStarted(response.result)
    },

    async startSubmission() {
      const startResp = await apiCall<RunnerSubmissionView>('/api/forms/form-submissions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ form_key: formKey, subject_type: subjectType, subject_id: subjectId }),
      })
      if (!startResp.ok || !startResp.result) {
        throw makeError('UNKNOWN', `Failed to start submission (status ${startResp.status}).`)
      }
      return viewToStarted(startResp.result)
    },

    async save(submissionId, body) {
      const response = await apiCall<RunnerSaveResult>(
        `/api/forms/form-submissions/${encodeURIComponent(submissionId)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
      )
      return { status: response.status, result: response.ok ? response.result : null }
    },

    async submit(submissionId, body) {
      const response = await apiCall<{ submission: RunnerSubmission }>(
        `/api/forms/form-submissions/${encodeURIComponent(submissionId)}/submit`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
      )
      return { status: response.status, result: response.ok ? response.result : null }
    },

    async uploadAttachment(submissionId, fieldKey, file) {
      const formData = buildUploadForm(fieldKey, file)
      const response = await apiCall<RunnerFileAttachmentRef | ApiErrorPayload>(
        `/api/forms/form-submissions/${encodeURIComponent(submissionId)}/attachments`,
        { method: 'POST', body: formData },
      )
      if (!response.ok || !response.result || !isAttachmentRef(response.result)) {
        throw uploadError(response.status, response.result)
      }
      return response.result
    },

    async deleteAttachment(submissionId, attachmentId) {
      const response = await apiCall<{ id?: string; removed?: boolean } | ApiErrorPayload>(
        `/api/forms/form-submissions/${encodeURIComponent(submissionId)}/attachments/${encodeURIComponent(attachmentId)}`,
        { method: 'DELETE' },
      )
      if (!response.ok) {
        throw deleteAttachmentError(response.status, response.result)
      }
    },

    attachmentDownloadUrl(submissionId, attachmentId) {
      return `/api/forms/submissions/${encodeURIComponent(submissionId)}/attachments/${encodeURIComponent(attachmentId)}`
    },

    async downloadPdf(submissionId) {
      await triggerPdfDownload(
        `/api/forms/public/submissions/${encodeURIComponent(submissionId)}/pdf`,
      )
    },
  }
}

function buildUploadForm(fieldKey: string, file: File): FormData {
  const formData = new FormData()
  formData.append('field_key', fieldKey)
  formData.append('file', file)
  return formData
}

type ApiErrorPayload = {
  error?: string
  message?: string
}

function isAttachmentRef(value: unknown): value is RunnerFileAttachmentRef {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof (value as { id?: unknown }).id === 'string'
    && (value as { id: string }).id.length > 0,
  )
}

function readServerError(payload: unknown): { code?: string; message?: string } {
  if (!payload || typeof payload !== 'object') return {}
  const record = payload as Record<string, unknown>
  const code = typeof record.error === 'string' && record.error.length > 0 ? record.error : undefined
  const message = typeof record.message === 'string' && record.message.length > 0 ? record.message : undefined
  return { code, message }
}

function uploadError(status: number, payload?: unknown): RunnerLoadError {
  const { code: serverCode, message: serverMessage } = readServerError(payload)
  if (status === 401) return makeError('UNAUTHORIZED', 'Your session for this form has expired.', serverCode)
  if (status === 409) {
    return makeError(
      'CONFLICT',
      'This form submission is no longer available.',
      serverCode ?? 'SUBMISSION_ERASED',
    )
  }
  if (status === 413) {
    if (serverCode === 'EMPTY') {
      return makeError('VALIDATION', 'The selected file is empty.', 'EMPTY')
    }
    return makeError('VALIDATION', 'The file is too large.', serverCode ?? 'TOO_LARGE')
  }
  if (status === 422) {
    if (serverCode === 'TOO_MANY_FILES') {
      return makeError('VALIDATION', 'The maximum number of files has been reached.', 'TOO_MANY_FILES')
    }
    if (serverCode === 'INVALID_STATUS') {
      return makeError(
        'VALIDATION',
        'This form has already been submitted and files can no longer be changed.',
        'INVALID_STATUS',
      )
    }
    if (serverCode === 'SCAN_REJECTED') {
      return makeError('VALIDATION', 'The file was rejected by the security scan.', 'SCAN_REJECTED')
    }
    if (serverCode === 'DISALLOWED_TYPE') {
      return makeError('VALIDATION', 'The file type is not allowed.', 'DISALLOWED_TYPE')
    }
    if (serverCode === 'INVALID_FIELD') {
      return makeError('VALIDATION', 'This field does not accept file uploads.', 'INVALID_FIELD')
    }
    return makeError('VALIDATION', serverMessage ?? 'The file could not be uploaded.', serverCode)
  }
  if (status === 429) {
    return makeError(
      'VALIDATION',
      'Too many requests. Please try again in a moment.',
      serverCode ?? 'RATE_LIMITED',
    )
  }
  return makeError('UNKNOWN', `Upload failed (status ${status}).`, serverCode)
}

function deleteAttachmentError(status: number, payload?: unknown): RunnerLoadError {
  const { code: serverCode, message: serverMessage } = readServerError(payload)
  if (status === 401) return makeError('UNAUTHORIZED', 'Your session for this form has expired.', serverCode)
  if (status === 403) return makeError('UNAUTHORIZED', 'You cannot modify files on this form.', serverCode ?? 'FORBIDDEN')
  if (status === 404) return makeError('NOT_FOUND', 'Attachment not found.', serverCode ?? 'NOT_FOUND')
  if (status === 409) {
    return makeError(
      'CONFLICT',
      'This form submission is no longer available.',
      serverCode ?? 'SUBMISSION_ERASED',
    )
  }
  if (status === 422) {
    if (serverCode === 'INVALID_STATUS') {
      return makeError(
        'VALIDATION',
        'This form has already been submitted and files can no longer be changed.',
        'INVALID_STATUS',
      )
    }
    return makeError('VALIDATION', serverMessage ?? 'Could not remove file.', serverCode)
  }
  if (status === 429) {
    return makeError(
      'VALIDATION',
      'Too many requests. Please try again in a moment.',
      serverCode ?? 'RATE_LIMITED',
    )
  }
  return makeError('UNKNOWN', `Could not remove file (status ${status}).`, serverCode)
}

function normalizeLocaleTag(value: string): string {
  return value.trim().toLowerCase().replace(/_/g, '-')
}

/**
 * Match a preferred locale (for example a personal invitation's) against the
 * locales a form supports: the exact tag first, then its base language
 * (`pl-PL` → `pl`). Returns `null` when the form supports neither.
 */
export function resolveRunnerLocale(
  preferred: string | null | undefined,
  supportedLocales: readonly string[] | null | undefined,
): string | null {
  if (!preferred || !supportedLocales?.length) return null
  const normalized = normalizeLocaleTag(preferred)
  if (!normalized) return null
  const exact = supportedLocales.find((entry) => normalizeLocaleTag(entry) === normalized)
  if (exact) return exact
  const language = normalized.split('-')[0]
  if (!language) return null
  return supportedLocales.find((entry) => normalizeLocaleTag(entry) === language) ?? null
}

// ============================================================================
// Anonymous client — public token endpoints (`/api/forms/public/*`).
//
// The submission access token is held in a closure and refreshed every time a
// PATCH returns a fresh `access_token`. `loadActiveSchema` adapts the
// pre-resolved public form context (no network); `loadResumeCandidates` returns
// the started/linked submission in personal mode and an empty list in open
// mode (each open start is a fresh submission).
// ============================================================================

export type PublicFormContext = {
  distribution_id: string
  form: {
    key: string
    name: string
    defaultLocale: string
    supportedLocales: string[]
  }
  schema: RunnerSchema
  ui_schema: Record<string, unknown>
  fieldIndex: Record<string, RunnerFieldDescriptor>
  requires_customer_auth: boolean
  default_locale: string
  completion?: { title: string | null; message: string | null }
  redirect_url?: string | null
  /**
   * Public-safe embed display hints (spec D6). Present only for embeddable open
   * distributions; never carries the framing allowlist (`allowedDomains`).
   */
  embed?: { theme: 'light' | 'dark' | 'auto' | null; autoResize: boolean } | null
  invitation?: {
    id: string
    status: string
    locale: string | null
  }
}

export type PublicStartResponse = {
  submission: RunnerSubmission
  revision: RunnerRevision
  decoded_data: Record<string, unknown>
  access_token: string
  expires_at: string
}

export type CreateAnonymousRuntimeClientArgs = {
  context: PublicFormContext
  started?: PublicStartResponse
  accessToken: string
  mode: 'open' | 'personal'
  slug?: string
  token?: string
}

type PublicSaveResponse = {
  revision: RunnerRevision
  access_token?: string
}

type PublicGetResponse = {
  submission: RunnerSubmission
  revision: RunnerRevision
  decoded_data: Record<string, unknown>
  actors: RunnerActor[]
}

function authHeaders(accessToken: string): Record<string, string> {
  return { authorization: `Bearer ${accessToken}` }
}

export function createAnonymousRuntimeClient(
  args: CreateAnonymousRuntimeClientArgs,
): RuntimeClient {
  const { context, mode, slug, token } = args
  let accessToken = args.accessToken
  let started = args.started

  function startedToState(payload: PublicStartResponse): RuntimeStartedState {
    return {
      submission: payload.submission,
      revision: payload.revision,
      decodedData: payload.decoded_data ?? {},
      actors: [],
    }
  }

  function activeSchema(): RunnerActiveFormResponse {
    const formVersionId = started?.submission.formVersionId ?? ''
    const roles = Array.isArray(context.schema['x-om-roles'])
      ? (context.schema['x-om-roles'] as string[])
      : []
    return {
      form: {
        id: context.distribution_id,
        key: context.form.key,
        name: context.form.name,
        defaultLocale: context.form.defaultLocale,
        supportedLocales: context.form.supportedLocales,
      },
      formVersion: {
        id: formVersionId,
        versionNumber: 1,
        schemaHash: '',
        registryVersion: '',
        roles,
      },
      schema: context.schema,
      uiSchema: context.ui_schema,
      fieldIndex: context.fieldIndex,
      callerRoles: roles,
    }
  }

  async function callStart(): Promise<PublicStartResponse> {
    const body: { slug?: string; token?: string; locale?: string } = {}
    if (mode === 'personal' && token) body.token = token
    else if (slug) body.slug = slug
    const startLocale =
      resolveRunnerLocale(context.invitation?.locale, context.form.supportedLocales)
      ?? context.default_locale
    if (startLocale) body.locale = startLocale
    const response = await apiCall<PublicStartResponse>('/api/forms/public/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (response.status === 409) {
      throw makeError('UNAUTHORIZED', 'This form requires you to sign in.')
    }
    if (response.status === 410) {
      throw makeError('NOT_FOUND', 'This form is no longer available.')
    }
    if (!response.ok || !response.result) {
      throw makeError('UNKNOWN', `Failed to start submission (status ${response.status}).`)
    }
    return response.result
  }

  return {
    async loadActiveSchema() {
      return activeSchema()
    },

    async loadResumeCandidates() {
      if (mode === 'open') return []
      if (started) {
        const candidate = started.submission
        if (candidate.status === 'draft' || candidate.status === 'reopened') {
          return [candidate]
        }
      }
      return []
    },

    async loadSubmissionDetail(submissionId: string) {
      const response = await apiCall<PublicGetResponse>(
        `/api/forms/public/submissions/${encodeURIComponent(submissionId)}`,
        { headers: authHeaders(accessToken) },
      )
      if (response.status === 401) {
        throw makeError('UNAUTHORIZED', 'Your session for this form has expired.')
      }
      if (response.status === 404) {
        throw makeError('NOT_FOUND', 'Submission not found.')
      }
      if (!response.ok || !response.result) {
        throw makeError('UNKNOWN', `Failed to load submission (status ${response.status}).`)
      }
      return {
        submission: response.result.submission,
        revision: response.result.revision,
        decodedData: response.result.decoded_data ?? {},
        actors: response.result.actors ?? [],
      }
    },

    async startSubmission() {
      if (!started) {
        started = await callStart()
        accessToken = started.access_token
      }
      return startedToState(started)
    },

    async save(submissionId, body) {
      const response = await apiCall<PublicSaveResponse>(
        `/api/forms/public/submissions/${encodeURIComponent(submissionId)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', ...authHeaders(accessToken) },
          body: JSON.stringify(body),
        },
      )
      if (response.ok && response.result) {
        if (response.result.access_token) accessToken = response.result.access_token
        return {
          status: response.status,
          result: { revision: response.result.revision, coalesced: false },
        }
      }
      return { status: response.status, result: null }
    },

    async submit(submissionId, body) {
      const response = await apiCall<{ submission: RunnerSubmission; redirect_url: string | null }>(
        `/api/forms/public/submissions/${encodeURIComponent(submissionId)}/submit`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...authHeaders(accessToken) },
          body: JSON.stringify(body),
        },
      )
      if (response.ok && response.result) {
        return { status: response.status, result: { submission: response.result.submission } }
      }
      return { status: response.status, result: null }
    },

    async uploadAttachment(submissionId, fieldKey, file) {
      const formData = buildUploadForm(fieldKey, file)
      const response = await apiCall<RunnerFileAttachmentRef | ApiErrorPayload>(
        `/api/forms/public/submissions/${encodeURIComponent(submissionId)}/attachments`,
        { method: 'POST', headers: authHeaders(accessToken), body: formData },
      )
      if (!response.ok || !response.result || !isAttachmentRef(response.result)) {
        throw uploadError(response.status, response.result)
      }
      return response.result
    },

    async deleteAttachment(submissionId, attachmentId) {
      const response = await apiCall<{ id?: string; removed?: boolean } | ApiErrorPayload>(
        `/api/forms/public/submissions/${encodeURIComponent(submissionId)}/attachments/${encodeURIComponent(attachmentId)}`,
        { method: 'DELETE', headers: authHeaders(accessToken) },
      )
      if (!response.ok) {
        throw deleteAttachmentError(response.status, response.result)
      }
    },

    attachmentDownloadUrl(submissionId, attachmentId) {
      return `/api/forms/public/submissions/${encodeURIComponent(submissionId)}/attachments/${encodeURIComponent(attachmentId)}`
    },

    async downloadPdf(submissionId) {
      await triggerPdfDownload(
        `/api/forms/public/submissions/${encodeURIComponent(submissionId)}/pdf`,
        authHeaders(accessToken),
      )
    },
  }
}
