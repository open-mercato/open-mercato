/**
 * Forms module — submission lifecycle commands.
 *
 * The handlers delegate the heavy lifting to `SubmissionService`. They exist
 * so admin/UI surfaces can route through the command bus and reuse the
 * standard logging/undo/audit plumbing that other modules rely on.
 *
 * Undoability matrix (per spec):
 *   submission.start           — undoable iff no revisions yet (always at start)
 *   submission.save            — NOT undoable (append-only revision chain)
 *   submission.submit          — undoable, inverse is `submission.reopen`
 *   submission.reopen          — undoable, inverse is re-submit
 *   submission.assign_actor    — undoable, inverse is revoke
 *   submission.revoke_actor    — undoable, inverse is re-assign
 *
 * `submission.anonymize` is intentionally NOT registered here — it lands in
 * phase 2b along with the rest of the compliance machinery.
 */

import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { SubmissionCommandContext } from '../lib/submission-commands'
import type {
  AssignActorArgs,
  ReopenArgs,
  RevokeActorArgs,
  SaveArgs,
  StartArgs,
  SubmissionService,
  SubmitArgs,
} from '../services/submission-service'

const requestBoundFields = [
  'tenantId', 'organizationId', 'submissionId', 'actorId', 'subjectId', 'subjectType',
  'formKey', 'initialRole', 'pinnedVersionId', 'distributionId', 'startedBy', 'savedBy', 'submittedBy',
  'submittedByPortalCustomer', 'reopenedBy', 'assignedBy', 'revokedBy',
]

function resolveSubmissionService(ctx: SubmissionCommandContext, input: Record<string, unknown>): SubmissionService {
  const target = ctx.submissionTarget
  if (target && requestBoundFields.some((field) => input[field] !== target[field])) throw forbidden()
  return ctx.container.resolve<SubmissionService>('formsSubmissionService')
}

const startHandler: CommandHandler<StartArgs, { submissionId: string; revisionId: string }> = {
  id: 'forms.submission.start',
  isUndoable: true,
  async execute(input, ctx: SubmissionCommandContext) {
    const service = resolveSubmissionService(ctx, input)
    await ctx.beforeSubmissionWrite?.()
    const view = ctx.beforeSubmissionCreate
      ? await service.start(input, { beforeCreate: ctx.beforeSubmissionCreate })
      : await service.start(input)
    if (ctx.submissionResults) ctx.submissionResults.start = view
    return { submissionId: view.submission.id, revisionId: view.revision.id }
  },
  async buildLog({ input, result }) {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('forms.submission.start', 'Start submission'),
      resourceKind: 'forms.submission',
      resourceId: result.submissionId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      payload: {
        formKey: input.formKey,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
      },
    }
  },
}

const saveHandler: CommandHandler<SaveArgs, { revisionId: string; coalesced: boolean }> = {
  id: 'forms.submission.save',
  isUndoable: false,
  async execute(input, ctx: SubmissionCommandContext) {
    const service = resolveSubmissionService(ctx, input)
    const outcome = ctx.beforeSubmissionSave
      ? await service.save(input, { beforeWrite: ctx.beforeSubmissionSave })
      : await service.save(input)
    if (ctx.submissionResults) ctx.submissionResults.save = outcome
    return { revisionId: outcome.revision.id, coalesced: outcome.coalesced }
  },
  async buildLog({ input, result }) {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('forms.submission.save', 'Save submission'),
      resourceKind: 'forms.submission',
      resourceId: input.submissionId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      payload: { coalesced: result.coalesced },
    }
  },
}

const submitHandler: CommandHandler<SubmitArgs, { submissionId: string }> = {
  id: 'forms.submission.submit',
  isUndoable: true,
  async execute(input, ctx: SubmissionCommandContext) {
    const service = resolveSubmissionService(ctx, input)
    await ctx.beforeSubmissionWrite?.()
    const submission = ctx.beforeSubmissionCommit
      ? await service.submit(input, { beforeCommit: ctx.beforeSubmissionCommit })
      : await service.submit(input)
    if (ctx.submissionResults) ctx.submissionResults.submit = submission
    return { submissionId: submission.id }
  },
  async buildLog({ input }) {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('forms.submission.submit', 'Submit submission'),
      resourceKind: 'forms.submission',
      resourceId: input.submissionId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    }
  },
}

const reopenHandler: CommandHandler<ReopenArgs, { submissionId: string }> = {
  id: 'forms.submission.reopen',
  isUndoable: true,
  async execute(input, ctx: SubmissionCommandContext) {
    const service = resolveSubmissionService(ctx, input)
    const submission = await service.reopen(input)
    if (ctx.submissionResults) ctx.submissionResults.reopen = submission
    return { submissionId: submission.id }
  },
  async buildLog({ input }) {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('forms.submission.reopen', 'Reopen submission'),
      resourceKind: 'forms.submission',
      resourceId: input.submissionId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    }
  },
}

const assignActorHandler: CommandHandler<AssignActorArgs, { actorId: string }> = {
  id: 'forms.submission.assign_actor',
  isUndoable: true,
  async execute(input, ctx: SubmissionCommandContext) {
    const service = resolveSubmissionService(ctx, input)
    const actor = await service.assignActor(input)
    if (ctx.submissionResults) ctx.submissionResults.assign_actor = actor
    return { actorId: actor.id }
  },
  async buildLog({ input, result }) {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('forms.submission.assign_actor', 'Assign submission actor'),
      resourceKind: 'forms.submission',
      resourceId: input.submissionId,
      relatedResourceKind: 'forms.submission_actor',
      relatedResourceId: result.actorId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      payload: { userId: input.userId, role: input.role },
    }
  },
}

const revokeActorHandler: CommandHandler<RevokeActorArgs, { ok: true }> = {
  id: 'forms.submission.revoke_actor',
  isUndoable: true,
  async execute(input, ctx: SubmissionCommandContext) {
    const service = resolveSubmissionService(ctx, input)
    await service.revokeActor(input)
    if (ctx.submissionResults) ctx.submissionResults.revoke_actor = undefined
    return { ok: true }
  },
  async buildLog({ input }) {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('forms.submission.revoke_actor', 'Revoke submission actor'),
      resourceKind: 'forms.submission',
      resourceId: input.submissionId,
      relatedResourceKind: 'forms.submission_actor',
      relatedResourceId: input.actorId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    }
  },
}

registerCommand(startHandler)
registerCommand(saveHandler)
registerCommand(submitHandler)
registerCommand(reopenHandler)
registerCommand(assignActorHandler)
registerCommand(revokeActorHandler)
