import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import type { DataExitSubjectAction, DataExitSubjectActor, DataExitSubjectTarget } from '../../../lib/data-exit-subject-contract'
import type { PrivacyCloseDisposition, PrivacyVerificationMethod } from '../lib/constants'
import type { CreateStaffPrivacyRequestInput, PrivacyRequestService } from '../lib/requestService'

/**
 * Module-owned commands for privacy request intake, verification, review confirmation,
 * execution confirmation, and closure. Intentionally omit undo/redo snapshots because
 * execution handoff is irreversible at the runner boundary and intake evidence is minimized.
 */

type VerifyCommandInput = {
  actor: DataExitSubjectActor
  requestId: string
  subjectRef: DataExitSubjectTarget
  verificationMethod: PrivacyVerificationMethod
  expectedUpdatedAt: string | null
}

type ReviewActionCommandInput = {
  actor: DataExitSubjectActor
  requestId: string
  action: DataExitSubjectAction
  planReference: string
  expectedUpdatedAt: string | null
}

type ConfirmActionCommandInput = {
  actor: DataExitSubjectActor
  requestId: string
  reviewToken: string
  confirmation: string
  expectedUpdatedAt: string | null
}

type CloseRequestCommandInput = {
  actor: DataExitSubjectActor
  requestId: string
  disposition: PrivacyCloseDisposition
  expectedUpdatedAt: string | null
}

const intakeCommand: CommandHandler<CreateStaffPrivacyRequestInput, { id: string; receipt: string; state: string; created: boolean; createdAt: string; updatedAt: string }> = {
  id: 'privacy.requests.intake',
  async execute(input, ctx) {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const { request, created } = await service.createStaffRequest(input)
    return {
      id: request.id,
      receipt: request.receipt,
      state: request.state,
      created,
      createdAt: request.createdAt.toISOString(),
      updatedAt: request.updatedAt.toISOString(),
    }
  },
  buildLog: ({ result, input }) => ({
    actionLabel: 'Record privacy request',
    resourceKind: 'privacy.request',
    resourceId: result.id,
    tenantId: input.tenantId,
    organizationId: input.organizationId ?? null,
    context: {
      receipt: result.receipt,
      requestedRight: input.requestedRight,
      source: input.source,
    },
  }),
}

const verifyCommand: CommandHandler<VerifyCommandInput, Awaited<ReturnType<PrivacyRequestService['verifySubject']>>> = {
  id: 'privacy.requests.verify',
  async execute(input, ctx) {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    return service.verifySubject(input)
  },
  buildLog: ({ result, input }) => ({
    actionLabel: 'Verify privacy request subject',
    resourceKind: 'privacy.request',
    resourceId: input.requestId,
    tenantId: result.tenantId,
    organizationId: result.organizationId ?? null,
    context: {
      verificationMethod: input.verificationMethod,
    },
  }),
}

const reviewActionCommand: CommandHandler<
  ReviewActionCommandInput,
  Awaited<ReturnType<PrivacyRequestService['reviewAction']>>
> = {
  id: 'privacy.requests.review_action',
  async execute(input, ctx) {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    return service.reviewAction(input)
  },
  buildLog: ({ result, input }) => ({
    actionLabel: 'Confirm privacy action preview',
    resourceKind: 'privacy.request',
    resourceId: input.requestId,
    tenantId: input.actor.tenantId ?? null,
    organizationId: input.actor.organizationId ?? null,
    context: {
      action: input.action,
      attemptId: result.attemptId,
    },
  }),
}

const confirmActionCommand: CommandHandler<
  ConfirmActionCommandInput,
  Awaited<ReturnType<PrivacyRequestService['confirmAction']>>
> = {
  id: 'privacy.requests.confirm_action',
  async execute(input, ctx) {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    return service.confirmAction(input)
  },
  buildLog: ({ result, input }) => ({
    actionLabel: 'Queue privacy request Data Exit action',
    resourceKind: 'privacy.request',
    resourceId: input.requestId,
    tenantId: input.actor.tenantId ?? null,
    organizationId: input.actor.organizationId ?? null,
    context: {
      attemptId: result.attemptId,
      runId: result.runId,
      status: result.status,
    },
  }),
}

const closeRequestCommand: CommandHandler<
  CloseRequestCommandInput,
  Awaited<ReturnType<PrivacyRequestService['closeRequest']>>
> = {
  id: 'privacy.requests.close',
  async execute(input, ctx) {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    return service.closeRequest(input)
  },
  buildLog: ({ result, input }) => ({
    actionLabel: 'Close privacy request',
    resourceKind: 'privacy.request',
    resourceId: input.requestId,
    tenantId: result.tenantId,
    organizationId: result.organizationId ?? null,
    context: {
      disposition: input.disposition,
      state: result.state,
    },
  }),
}

registerCommand(intakeCommand)
registerCommand(verifyCommand)
registerCommand(reviewActionCommand)
registerCommand(confirmActionCommand)
registerCommand(closeRequestCommand)
