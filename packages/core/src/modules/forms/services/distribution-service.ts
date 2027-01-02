/**
 * Forms DistributionService — phase 2d.
 *
 * Orchestrates the distribution / invitation layer that puts a published form
 * in front of an unauthenticated participant and bootstraps an anonymous
 * submission by delegating to the unchanged `SubmissionService`.
 *
 * Invariants:
 *  - Every query is tenant-scoped (`organization_id` + `tenant_id`) EXCEPT the
 *    two deliberately-global lookups — by random `public_slug` and by
 *    `token_hash` — both high-entropy and globally unique in practice. After a
 *    global lookup the org/tenant scope is taken from the found row and used
 *    for every subsequent query.
 *  - Recipient PII (`recipient_email` / `recipient_name`) is encrypted via the
 *    GLOBAL pipeline; reads that need the plaintext use `findOneWithDecryption`.
 *  - The submission access token never carries org/tenant — those are
 *    re-derived from the persisted submission downstream (see runtime-principal).
 */

import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  Form,
  FormDistribution,
  FormInvitation,
  FormSubmission,
  FormVersion,
} from '../data/entities'
import { publicDistributionSlugSchema } from '../data/validators'
import type { CompiledFormVersion } from './form-version-compiler'
import { SubmissionServiceError, type StartArgs, type SubmissionService, type SubmissionViewModel } from './submission-service'
import type { StructuredLogger } from '../lib/log-redaction'
import { buildFrameAncestorsCsp, isEmbedEnabled, readEmbedSettings } from '../lib/embed-frame-policy'
import { formsEventPayloadSchemas } from '../events-payloads'
import {
  getAccessTokenTtlSeconds,
  hashInvitationToken,
  signAccessToken,
} from './distribution-token'

export type DistributionServiceErrorCode =
  | 'NOT_FOUND'
  | 'GONE'
  | 'INVALID_STATUS'
  | 'ALREADY_SUBMITTED'

/**
 * `Symbol.for` so the brand survives module duplication across bundle
 * boundaries. `instanceof` does NOT: Next can load this module in more than
 * one chunk, and once a second copy of the class exists an error thrown
 * through one copy fails `instanceof` against the other — silently
 * downgrading a mapped domain error to a 500. Mirrors `CrudHttpError`.
 */
const DISTRIBUTION_SERVICE_ERROR_MARKER = Symbol.for('@open-mercato/forms/DistributionServiceError')

export class DistributionServiceError extends Error {
  readonly [DISTRIBUTION_SERVICE_ERROR_MARKER] = true
  readonly code: DistributionServiceErrorCode
  readonly httpStatus: number
  readonly details?: Record<string, unknown>

  constructor(
    code: DistributionServiceErrorCode,
    message: string,
    httpStatus: number,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'DistributionServiceError'
    this.code = code
    this.httpStatus = httpStatus
    this.details = details
  }
}

type DistributionEvents = {
  'forms.invitation.opened': z.infer<typeof formsEventPayloadSchemas['forms.invitation.opened']>
  'forms.invitation.submitted': z.infer<typeof formsEventPayloadSchemas['forms.invitation.submitted']>
}

export type DistributionServiceOptions = {
  emFactory: () => EntityManager
  submissionService: SubmissionService
  /** Pluggable, schema-validated event emitter — wired in di.ts. */
  emitEvent: <K extends keyof DistributionEvents>(eventId: K, payload: DistributionEvents[K]) => Promise<void> | void
  now?: () => Date
  logger?: StructuredLogger
}

const noopLogger: StructuredLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

export const INVITATION_ACCESS_CLOSED_STATUSES: ReadonlySet<string> = new Set(['revoked', 'expired'])

const INVITATION_TERMINAL_STATUSES: ReadonlySet<string> = new Set(['submitted', ...INVITATION_ACCESS_CLOSED_STATUSES])

const INVITATION_UNOPENED_STATUSES: ReadonlySet<string> = new Set(['pending', 'sent'])

/** Runs inside the transaction that creates the submission and ties the invitation to it. */
export type LinkInvitation = (trx: EntityManager, submissionId: string) => Promise<void>

export type BeginAnonymousArgs = {
  startSubmission?: (
    input: StartArgs,
    persistInvitation: () => Promise<void>,
    linkInvitation: LinkInvitation,
  ) => Promise<SubmissionViewModel>
  distribution: FormDistribution
  invitation?: FormInvitation
  locale?: string | null
}

export type BeginAnonymousResult = {
  view: SubmissionViewModel
  invitation: FormInvitation
  accessToken: string
  expiresAt: string
}

export type FormContextResult = {
  form: Form
  formVersion: FormVersion
  compiled: CompiledFormVersion
}

export type ResolvePortalStartDistributionArgs = {
  formKey: string
  organizationId: string
  tenantId: string
  subjectType: string
  subjectId: string
  distributionId?: string | null
  slug?: string | null
}

export type ReservePortalResponseSlotArgs = {
  submission: FormSubmission
  organizationId: string
  tenantId: string
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function readSubmissionDistributionId(
  submitMetadata: Record<string, unknown> | null | undefined,
): string | null {
  if (!submitMetadata || typeof submitMetadata !== 'object' || Array.isArray(submitMetadata)) {
    return null
  }
  const value = submitMetadata.distributionId
  return typeof value === 'string' && UUID_PATTERN.test(value) ? value : null
}

export class DistributionService {
  private readonly emFactory: () => EntityManager
  private readonly submissionService: SubmissionService
  private readonly emitEvent: DistributionServiceOptions['emitEvent']
  private readonly now: () => Date
  private readonly logger: StructuredLogger

  constructor(options: DistributionServiceOptions) {
    this.emFactory = options.emFactory
    this.submissionService = options.submissionService
    this.emitEvent = options.emitEvent
    this.now = options.now ?? (() => new Date())
    this.logger = options.logger ?? noopLogger
  }

  // --------------------------------------------------------------------------
  // Embed eligibility (spec D5 / R-RS-2)
  // --------------------------------------------------------------------------

  /**
   * True only when a distribution may be framed on a third-party website:
   * an active OPEN distribution that does not require customer auth and has
   * opted in via a valid, non-empty `settings.embed` allowlist. There is no
   * session inside a third-party iframe, so personal / auth-required / disabled
   * distributions are never embeddable.
   */
  isEmbeddable(distribution: FormDistribution): boolean {
    if (distribution.mode !== 'open') return false
    if (distribution.status !== 'active') return false
    if (distribution.requireCustomerAuth) return false
    return isEmbedEnabled(readEmbedSettings(distribution.settings))
  }

  /**
   * Resolves the `frame-ancestors` CSP directive for the `/embed/:slug` host
   * page WITHOUT enforcing the runtime availability window — framing is
   * permitted for any config-embeddable distribution (open + active + !auth +
   * opted-in allowlist) so the iframe can still load and render a graceful
   * "unavailable" state for a capped / out-of-window form. Fails closed
   * (`frame-ancestors 'none'`) for unknown or non-embeddable slugs.
   */
  async getEmbedPolicyBySlug(
    slug: string,
  ): Promise<{ frameAncestors: string; embeddable: boolean }> {
    const parsedSlug = publicDistributionSlugSchema.safeParse(slug)
    if (!parsedSlug.success) return { frameAncestors: "frame-ancestors 'none'", embeddable: false }
    const em = this.emFactory()
    const distribution = await em.findOne(FormDistribution, {
      publicSlug: parsedSlug.data,
      deletedAt: null,
    })
    if (!distribution) return { frameAncestors: "frame-ancestors 'none'", embeddable: false }
    const embeddable = this.isEmbeddable(distribution)
    const frameAncestors = embeddable
      ? buildFrameAncestorsCsp(readEmbedSettings(distribution.settings))
      : "frame-ancestors 'none'"
    return { frameAncestors, embeddable }
  }

  // --------------------------------------------------------------------------
  // Resolve — open link (global slug lookup)
  // --------------------------------------------------------------------------

  async resolveBySlug(slug: string): Promise<{ distribution: FormDistribution }> {
    const parsedSlug = publicDistributionSlugSchema.safeParse(slug)
    if (!parsedSlug.success) {
      throw new DistributionServiceError('NOT_FOUND', 'Distribution not found.', 404)
    }
    const em = this.emFactory()
    const distribution = await em.findOne(FormDistribution, {
      publicSlug: parsedSlug.data,
      deletedAt: null,
    })
    if (!distribution) {
      throw new DistributionServiceError('NOT_FOUND', 'Distribution not found.', 404)
    }
    this.assertDistributionAvailable(distribution)
    return { distribution }
  }

  // --------------------------------------------------------------------------
  // Resolve — personal invitation (global token-hash lookup)
  // --------------------------------------------------------------------------

  async resolveByToken(rawToken: string): Promise<{ invitation: FormInvitation; distribution: FormDistribution }> {
    const em = this.emFactory()
    const tokenHash = hashInvitationToken(rawToken)
    // Locate the row first (no scope) to derive org/tenant, then re-read with
    // decryption scoped to that row so recipient PII is available to the caller.
    const located = await em.findOne(FormInvitation, {
      tokenHash,
      deletedAt: null,
    })
    if (!located) {
      throw new DistributionServiceError('NOT_FOUND', 'Invitation not found.', 404)
    }
    let invitation = await findOneWithDecryption(
      em,
      FormInvitation,
      { id: located.id, organizationId: located.organizationId, tenantId: located.tenantId, deletedAt: null },
      undefined,
      { organizationId: located.organizationId, tenantId: located.tenantId },
    )
    if (!invitation) {
      throw new DistributionServiceError('NOT_FOUND', 'Invitation not found.', 404)
    }

    this.assertInvitationUsable(invitation)

    const distribution = await em.findOne(FormDistribution, {
      id: invitation.distributionId,
      organizationId: invitation.organizationId,
      tenantId: invitation.tenantId,
      deletedAt: null,
    })
    if (!distribution) {
      throw new DistributionServiceError('NOT_FOUND', 'Distribution not found.', 404)
    }
    this.assertDistributionAvailable(distribution)

    // Mark opened on first resolve from a pre-fill status.
    if (INVITATION_UNOPENED_STATUSES.has(invitation.status)) {
      const seen = invitation
      const { current, opened } = await em.transactional(async (trx) => {
        const current = await this.lockUsableInvitation(trx, seen)
        const opened = INVITATION_UNOPENED_STATUSES.has(current.status)
        if (opened) {
          current.status = 'opened'
          current.openedAt = this.now()
          await trx.flush()
        }
        return { current, opened }
      }, { clear: true })
      invitation = current
      if (opened) await this.safeEmit('forms.invitation.opened', { invitationId: invitation.id })
    }

    return { invitation, distribution }
  }

  // --------------------------------------------------------------------------
  // Form context — resolve the served form version for a distribution
  // --------------------------------------------------------------------------

  async getFormContext(args: { distribution: FormDistribution }): Promise<FormContextResult> {
    const { distribution } = args
    const em = this.emFactory()
    const form = await em.findOne(Form, {
      id: distribution.formId,
      organizationId: distribution.organizationId,
      tenantId: distribution.tenantId,
      deletedAt: null,
    })
    if (!form) {
      throw new DistributionServiceError('NOT_FOUND', 'Form not found.', 404)
    }
    if (distribution.pinnedVersionId) {
      return this.submissionService.getPinnedFormVersionByKey({
        organizationId: distribution.organizationId,
        tenantId: distribution.tenantId,
        formKey: form.key,
        pinnedVersionId: distribution.pinnedVersionId,
      })
    }
    return this.submissionService.getActiveFormVersionByKey({
      organizationId: distribution.organizationId,
      tenantId: distribution.tenantId,
      formKey: form.key,
    })
  }

  // --------------------------------------------------------------------------
  // Begin anonymous — mint/link invitation, start submission, sign token
  // --------------------------------------------------------------------------

  async beginAnonymous(args: BeginAnonymousArgs): Promise<BeginAnonymousResult> {
    const { distribution } = args
    this.assertDistributionAvailable(distribution)

    const em = this.emFactory()
    const form = await em.findOne(Form, {
      id: distribution.formId,
      organizationId: distribution.organizationId,
      tenantId: distribution.tenantId,
      deletedAt: null,
    })
    if (!form) {
      throw new DistributionServiceError('NOT_FOUND', 'Form not found.', 404)
    }

    let invitation: FormInvitation
    if (args.invitation) {
      invitation = args.invitation
      this.assertInvitationUsable(invitation)
      // Resume: invitation already has a submission — return the existing one.
      if (invitation.submissionId) {
        return this.resumeExisting(distribution, form.key, invitation)
      }
    } else {
      const now = this.now()
      invitation = em.create(FormInvitation, {
        id: randomUUID(),
        distributionId: distribution.id,
        organizationId: distribution.organizationId,
        tenantId: distribution.tenantId,
        recipientEmail: null,
        recipientName: null,
        recipientRef: null,
        role: null,
        tokenHash: null,
        status: 'started',
        submissionId: null,
        locale: args.locale ?? distribution.defaultLocale ?? null,
        sendCount: 0,
        createdBy: null,
        createdAt: now,
        updatedAt: now,
      }, { persist: false })
    }

    const persistInvitation = async () => {
      if (args.invitation) return
      em.persist(invitation)
      await em.flush()
    }
    const outcome: { linked?: FormInvitation; startedElsewhere?: FormInvitation } = {}
    const linkInvitation: LinkInvitation = async (trx, submissionId) => {
      const current = await this.lockUsableInvitation(trx, invitation)
      if (current.submissionId) {
        outcome.startedElsewhere = current
        throw new DistributionServiceError('INVALID_STATUS', 'Invitation already has a submission.', 409)
      }
      current.submissionId = submissionId
      current.status = 'started'
      current.startedAt = this.now()
      if (!current.locale) current.locale = args.locale ?? distribution.defaultLocale ?? null
      await trx.flush()
      outcome.linked = current
    }
    const startSubmission = args.startSubmission ?? (async (input: StartArgs) => {
      await persistInvitation()
      return this.submissionService.start(input, { beforeCreate: linkInvitation })
    })
    let view: SubmissionViewModel
    try {
      view = await startSubmission({
        organizationId: distribution.organizationId,
        tenantId: distribution.tenantId,
        formKey: form.key,
        subjectType: 'forms_invitation',
        subjectId: invitation.id,
        startedBy: invitation.id,
        initialRole: invitation.role ?? null,
        pinnedVersionId: distribution.pinnedVersionId ?? undefined,
      }, persistInvitation, linkInvitation)
    } catch (error) {
      if (outcome.startedElsewhere) return this.resumeExisting(distribution, form.key, outcome.startedElsewhere)
      throw error
    }
    if (!outcome.linked) throw new Error('[internal] The submission was started without linking its invitation')

    const role = view.actors[0]?.role ?? invitation.role ?? null
    return this.issueAccess(view, outcome.linked, role)
  }

  /**
   * Locks the invitation row and re-checks it against what is committed now, so
   * a revoke, expiry, erasure or reissued link that landed first wins.
   */
  private async lockUsableInvitation(trx: EntityManager, seen: FormInvitation): Promise<FormInvitation> {
    const scope = { organizationId: seen.organizationId, tenantId: seen.tenantId }
    const invitation = await findOneWithDecryption(
      trx,
      FormInvitation,
      { id: seen.id, ...scope, tokenHash: seen.tokenHash ?? null, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      scope,
    )
    if (!invitation) {
      throw new DistributionServiceError('NOT_FOUND', 'Invitation not found.', 404)
    }
    this.assertInvitationUsable(invitation)
    return invitation
  }

  // --------------------------------------------------------------------------
  // Portal sign-in distribution enforcement (#14657)
  // --------------------------------------------------------------------------

  /**
   * Resolves and validates the sign-in distribution (`requireCustomerAuth: true`)
   * governing a portal customer start.
   *
   * - Forms with NO sign-in distributions return `null` (preserving legacy
   *   portal start behavior unless the caller explicitly named a distribution).
   * - Explicit `distributionId` and/or `slug` must belong to the form and
   *   tenant/org scope with `requireCustomerAuth: true` (else 404).
   * - Enforces `assertDistributionAvailable` (410 GONE on paused/closed/
   *   not-open/expired/capped) and `allowMultipleSubmissions: false`
   *   (409 ALREADY_SUBMITTED when this customer already submitted).
   */
  async resolvePortalStartDistribution(
    args: ResolvePortalStartDistributionArgs,
  ): Promise<FormDistribution | null> {
    const em = this.emFactory()
    const form = await em.findOne(Form, {
      organizationId: args.organizationId,
      tenantId: args.tenantId,
      key: args.formKey,
      deletedAt: null,
    })
    if (!form || form.status !== 'active') {
      return null
    }

    const explicitId = args.distributionId?.trim() || null
    const explicitSlug = args.slug?.trim() || null
    let selected: FormDistribution | null = null

    if (explicitId || explicitSlug) {
      if (explicitSlug && !publicDistributionSlugSchema.safeParse(explicitSlug).success) {
        throw new DistributionServiceError('NOT_FOUND', 'Distribution not found.', 404)
      }
      const where: Record<string, unknown> = {
        organizationId: args.organizationId,
        tenantId: args.tenantId,
        formId: form.id,
        requireCustomerAuth: true,
        deletedAt: null,
      }
      if (explicitId) where.id = explicitId
      if (explicitSlug) where.publicSlug = explicitSlug
      selected = await em.findOne(FormDistribution, where as never)
      if (!selected) {
        throw new DistributionServiceError('NOT_FOUND', 'Distribution not found.', 404)
      }
      this.assertDistributionAvailable(selected)
    } else {
      const signInDistributions = await em.find(
        FormDistribution,
        {
          organizationId: args.organizationId,
          tenantId: args.tenantId,
          formId: form.id,
          requireCustomerAuth: true,
          deletedAt: null,
        },
        { orderBy: { createdAt: 'ASC', id: 'ASC' } },
      )
      if (signInDistributions.length === 0) {
        return null
      }
      let firstUnavailableError: DistributionServiceError | null = null
      for (const candidate of signInDistributions) {
        try {
          this.assertDistributionAvailable(candidate)
          selected = candidate
          break
        } catch (error) {
          if (isDistributionServiceError(error) && !firstUnavailableError) {
            firstUnavailableError = error
          } else if (!isDistributionServiceError(error)) {
            throw error
          }
        }
      }
      if (!selected) {
        throw firstUnavailableError ?? new DistributionServiceError('GONE', 'Distribution is not available.', 410)
      }
    }

    if (!selected.allowMultipleSubmissions) {
      await this.assertCustomerHasNotSubmitted(
        {
          formId: form.id,
          distributionId: selected.id,
          organizationId: args.organizationId,
          tenantId: args.tenantId,
          subjectType: args.subjectType,
          subjectId: args.subjectId,
        },
        em,
      )
    }

    return selected
  }

  /**
   * Reserves a response slot and enforces `allowMultipleSubmissions` inside the
   * submit transaction for signed-in customer submissions.
   *
   * Returns `null` when the form has no sign-in distributions and the
   * submission carries no recorded distribution ID.
   */
  async reservePortalResponseSlot(
    args: ReservePortalResponseSlotArgs,
    trx: EntityManager,
  ): Promise<FormDistribution | null> {
    const formVersion = await trx.findOne(FormVersion, {
      id: args.submission.formVersionId,
      organizationId: args.organizationId,
      tenantId: args.tenantId,
    })
    if (!formVersion) return null

    const recordedDistributionId = readSubmissionDistributionId(args.submission.submitMetadata)
    let lockedDistribution: FormDistribution | null = null

    if (recordedDistributionId) {
      const target = await trx.findOne(
        FormDistribution,
        {
          id: recordedDistributionId,
          formId: formVersion.formId,
          organizationId: args.organizationId,
          tenantId: args.tenantId,
          deletedAt: null,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      )
      if (!target) {
        throw new DistributionServiceError('GONE', 'Distribution is not available.', 410)
      }
      this.assertDistributionAvailable(target)
      lockedDistribution = target
    } else {
      const signInDistributions = await trx.find(
        FormDistribution,
        {
          organizationId: args.organizationId,
          tenantId: args.tenantId,
          formId: formVersion.formId,
          requireCustomerAuth: true,
          deletedAt: null,
        },
        { orderBy: { createdAt: 'ASC', id: 'ASC' } },
      )
      if (signInDistributions.length === 0) {
        return null
      }
      let firstUnavailableError: DistributionServiceError | null = null
      for (const candidate of signInDistributions) {
        const lockedCandidate = await trx.findOne(
          FormDistribution,
          {
            id: candidate.id,
            organizationId: args.organizationId,
            tenantId: args.tenantId,
            requireCustomerAuth: true,
            deletedAt: null,
          },
          { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        )
        if (!lockedCandidate) continue
        try {
          this.assertDistributionAvailable(lockedCandidate)
          lockedDistribution = lockedCandidate
          break
        } catch (error) {
          if (isDistributionServiceError(error) && error.code === 'GONE') {
            if (!firstUnavailableError) firstUnavailableError = error
            continue
          }
          throw error
        }
      }
      if (!lockedDistribution) {
        throw firstUnavailableError ?? new DistributionServiceError('GONE', 'Distribution is not available.', 410)
      }
    }

    if (!lockedDistribution.allowMultipleSubmissions) {
      await this.assertCustomerHasNotSubmitted(
        {
          formId: formVersion.formId,
          distributionId: lockedDistribution.id,
          organizationId: args.organizationId,
          tenantId: args.tenantId,
          subjectType: args.submission.subjectType,
          subjectId: args.submission.subjectId,
          excludeSubmissionId: args.submission.id,
        },
        trx,
      )
    }

    await this.reserveResponseSlot(
      {
        distributionId: lockedDistribution.id,
        organizationId: args.organizationId,
        tenantId: args.tenantId,
      },
      trx,
    )

    args.submission.submitMetadata = {
      ...(args.submission.submitMetadata ?? {}),
      distributionId: lockedDistribution.id,
    }

    return lockedDistribution
  }

  // --------------------------------------------------------------------------
  // Reserve a response slot (atomic cap enforcement — R-2d-5)
  // --------------------------------------------------------------------------

  async reserveResponseSlot(
    args: { distributionId: string; organizationId: string; tenantId: string },
    trx?: EntityManager,
  ): Promise<void> {
    const reserve = async (tx: EntityManager) => {
      const distribution = await tx.findOne(
        FormDistribution,
        {
          id: args.distributionId,
          organizationId: args.organizationId,
          tenantId: args.tenantId,
          deletedAt: null,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      )
      if (!distribution) {
        throw new DistributionServiceError('NOT_FOUND', 'Distribution not found.', 404)
      }
      this.assertDistributionAvailable(distribution)
      distribution.responseCount += 1
      await tx.flush()
    }
    if (trx) {
      await reserve(trx)
      return
    }
    const em = this.emFactory()
    await em.transactional(reserve, { clear: true })
  }

  // --------------------------------------------------------------------------
  // Invitation check inside the submit transaction
  // --------------------------------------------------------------------------

  /**
   * Locks the invitation after the submission row and before the distribution
   * row. `submitted` is accepted because a staff reopen lets the same response
   * be submitted again; only the submission linked to the invitation may be.
   */
  async assertInvitationAcceptsSubmit(
    args: { invitationId: string; submissionId: string; organizationId: string; tenantId: string },
    trx: EntityManager,
  ): Promise<void> {
    const invitation = await trx.findOne(
      FormInvitation,
      {
        id: args.invitationId,
        organizationId: args.organizationId,
        tenantId: args.tenantId,
        deletedAt: null,
      },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    )
    if (!invitation || invitation.submissionId !== args.submissionId) {
      throw new DistributionServiceError('NOT_FOUND', 'Invitation not found.', 404)
    }
    if (INVITATION_ACCESS_CLOSED_STATUSES.has(invitation.status)) {
      throw new DistributionServiceError('GONE', `Invitation is ${invitation.status}.`, 410, {
        status: invitation.status,
      })
    }
    if (invitation.expiresAt && this.now().getTime() >= invitation.expiresAt.getTime()) {
      throw new DistributionServiceError('GONE', 'Invitation is expired.', 410)
    }
  }

  // --------------------------------------------------------------------------
  // Mark invitation submitted
  // --------------------------------------------------------------------------

  async markInvitationSubmitted(args: {
    invitationId: string
    organizationId: string
    tenantId: string
    submissionId: string
  }): Promise<void> {
    const em = this.emFactory()
    const marked = await em.transactional(async (trx) => {
      const invitation = await trx.findOne(
        FormInvitation,
        {
          id: args.invitationId,
          organizationId: args.organizationId,
          tenantId: args.tenantId,
          deletedAt: null,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )
      if (!invitation) {
        throw new DistributionServiceError('NOT_FOUND', 'Invitation not found.', 404)
      }
      if (INVITATION_ACCESS_CLOSED_STATUSES.has(invitation.status)) {
        this.logger.warn(
          {
            event: 'forms.distribution.invitation_submit_skipped',
            invitationId: invitation.id,
            submissionId: args.submissionId,
            status: invitation.status,
          },
          'Invitation access closed before submit; status left unchanged.',
        )
        return false
      }
      invitation.status = 'submitted'
      invitation.submittedAt = this.now()
      await trx.flush()
      return true
    })
    if (!marked) return
    await this.safeEmit('forms.invitation.submitted', {
      invitationId: args.invitationId,
      submissionId: args.submissionId,
    })
  }

  // --------------------------------------------------------------------------
  // Slide the access-token expiry (used by the autosave route)
  // --------------------------------------------------------------------------

  refreshAccessToken(
    submissionId: string,
    invitationId: string,
    role: string | null,
    invitationExpiresAt?: Date | null,
  ): string {
    return signAccessToken({
      submissionId,
      invitationId,
      role,
      expiresAtSeconds: this.expiresAtSeconds(invitationExpiresAt),
    })
  }

  // --------------------------------------------------------------------------
  // Helpers
  // --------------------------------------------------------------------------

  private async resumeExisting(
    distribution: FormDistribution,
    formKey: string,
    invitation: FormInvitation,
  ): Promise<BeginAnonymousResult> {
    const view = await this.submissionService.getCurrent({
      organizationId: invitation.organizationId,
      tenantId: invitation.tenantId,
      submissionId: invitation.submissionId as string,
      viewerRole: invitation.role ?? null,
      viewerUserId: invitation.id,
    })
    if (view.submission.erasedAt) {
      throw new SubmissionServiceError(
        'SUBMISSION_ERASED',
        'Submission has been erased and cannot be resumed.',
        409,
      )
    }
    void distribution
    void formKey
    const role = view.actors.find((actor) => actor.userId === invitation.id)?.role
      ?? invitation.role
      ?? view.actors[0]?.role
      ?? null
    return this.issueAccess(view, invitation, role)
  }

  private issueAccess(
    view: SubmissionViewModel,
    invitation: FormInvitation,
    role: string | null,
  ): BeginAnonymousResult {
    const expiresAtSeconds = this.expiresAtSeconds(invitation.expiresAt)
    const accessToken = signAccessToken({
      submissionId: view.submission.id,
      invitationId: invitation.id,
      role,
      expiresAtSeconds,
    })
    return {
      view,
      invitation,
      accessToken,
      expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
    }
  }

  private expiresAtSeconds(invitationExpiresAt?: Date | null): number {
    const tokenExpiresAt = Math.floor(this.now().getTime() / 1000) + getAccessTokenTtlSeconds()
    return invitationExpiresAt
      ? Math.min(tokenExpiresAt, Math.floor(invitationExpiresAt.getTime() / 1000))
      : tokenExpiresAt
  }

  assertDistributionAvailable(distribution: FormDistribution): void {
    if (distribution.status !== 'active') {
      throw new DistributionServiceError('GONE', 'Distribution is not active.', 410, {
        status: distribution.status,
      })
    }
    const now = this.now().getTime()
    if (distribution.opensAt && now < distribution.opensAt.getTime()) {
      throw new DistributionServiceError('GONE', 'Distribution is not open yet.', 410)
    }
    if (distribution.closesAt && now > distribution.closesAt.getTime()) {
      throw new DistributionServiceError('GONE', 'Distribution is closed.', 410)
    }
    if (distribution.maxResponses != null && distribution.responseCount >= distribution.maxResponses) {
      throw new DistributionServiceError('GONE', 'Distribution response cap reached.', 410)
    }
  }

  private async assertCustomerHasNotSubmitted(
    args: {
      formId: string
      distributionId: string
      organizationId: string
      tenantId: string
      subjectType: string
      subjectId: string
      excludeSubmissionId?: string
    },
    em: EntityManager,
  ): Promise<void> {
    const versions = await em.find(FormVersion, {
      formId: args.formId,
      organizationId: args.organizationId,
      tenantId: args.tenantId,
    })
    if (versions.length === 0) return
    const versionIds = versions.map((version) => version.id)
    const normalizedSubjectId = args.subjectId.toLowerCase()
    const priorSubmissions = await em.find(FormSubmission, {
      organizationId: args.organizationId,
      tenantId: args.tenantId,
      formVersionId: { $in: versionIds } as never,
      subjectType: args.subjectType,
      subjectId: normalizedSubjectId,
      status: 'submitted',
      deletedAt: null,
    })
    const conflict = priorSubmissions.find((entry) => {
      if (args.excludeSubmissionId && entry.id === args.excludeSubmissionId) return false
      const priorDistributionId = readSubmissionDistributionId(entry.submitMetadata)
      return priorDistributionId === null || priorDistributionId === args.distributionId
    })
    if (conflict) {
      throw new DistributionServiceError(
        'ALREADY_SUBMITTED',
        'A response has already been submitted for this form.',
        409,
      )
    }
  }

  private assertInvitationUsable(invitation: FormInvitation): void {
    if (INVITATION_TERMINAL_STATUSES.has(invitation.status)) {
      throw new DistributionServiceError('GONE', `Invitation is ${invitation.status}.`, 410, {
        status: invitation.status,
      })
    }
    if (invitation.expiresAt && this.now().getTime() >= invitation.expiresAt.getTime()) {
      throw new DistributionServiceError('GONE', 'Invitation is expired.', 410)
    }
  }

  private async safeEmit<K extends keyof DistributionEvents>(
    eventId: K,
    payload: DistributionEvents[K],
  ): Promise<void> {
    try {
      await this.emitEvent(eventId, payload)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown emit error'
      this.logger.warn(
        { event: 'forms.distribution.event_emit_failed', eventId, message },
        'forms distribution event emission failed',
      )
    }
  }
}

/** Brand check for DistributionServiceError — use instead of `instanceof`. */
export function isDistributionServiceError(error: unknown): error is DistributionServiceError {
  return typeof error === 'object' && error !== null && (DISTRIBUTION_SERVICE_ERROR_MARKER in error)
}
