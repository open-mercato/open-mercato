import { defineAiTool } from '@open-mercato/shared/lib/ai/tool-definition'
import type { AiToolDefinition, McpToolContext } from '@open-mercato/shared/lib/ai/tool-types'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { DataExitSubjectActor } from '../../lib/data-exit-subject-contract'
import {
  privacyMcpRecordRequestSchema,
  type PrivacyMcpRecordRequestInput,
} from './data/validators'
import { canActorAccessScope, isValidUuid, resolveActorCurrentAccess } from './lib/access'
import { PrivacyRequestError } from './lib/errors'
import { captureMcpOriginIp } from './lib/ip'
import type { PrivacyRequestService } from './lib/requestService'

export type PrivacyMcpRecordRequestOutput = {
  id: string
  recordId: string
  receipt: string
  state: string
}

type McpContextWithOrigin = McpToolContext & {
  trustedOriginIp?: string | null
  mcpTransport?: 'stdio' | 'http' | 'unknown'
  approvedPendingActionId?: string | null
}

export const recordPrivacyRequestTool = defineAiTool<
  PrivacyMcpRecordRequestInput,
  PrivacyMcpRecordRequestOutput
>({
  name: 'privacy.record_request',
  displayName: 'Record privacy request',
  description:
    'Records a scoped GDPR access/export or personal-data removal request in the Enterprise privacy inbox and returns its opaque receipt. Does not verify subjects, preview impact, or queue Data Exit execution.',
  inputSchema: privacyMcpRecordRequestSchema,
  requiredFeatures: ['privacy.requests.intake'],
  tags: ['privacy', 'gdpr', 'intake'],
  isMutation: true,
  isDestructive: false,
  mcp: {
    expose: true,
    approvalMode: 'queue',
  },
  async loadBeforeRecord(rawInput, context) {
    if (!context.tenantId) return null
    const input = privacyMcpRecordRequestSchema.parse(rawInput)
    const organizationId = input.organizationId !== undefined ? input.organizationId : (context.organizationId ?? null)
    const subjectDisplay = input.subjectRef
      ? `${input.subjectRef.kind}:${input.subjectRef.maskedLabel ?? input.subjectRef.id}`
      : null
    return {
      recordId: input.controllerReference ?? (input.subjectRef ? `${input.subjectRef.kind}:${input.subjectRef.id}` : input.idempotencyKey),
      entityType: 'privacy.request',
      recordVersion: null,
      operation: 'create',
      before: {},
      after: {
        requestedRight: input.requestedRight,
        ...(subjectDisplay ? { subject: subjectDisplay } : {}),
        ...(input.controllerReference ? { controllerReference: input.controllerReference } : {}),
        ...(input.receivedAt ? { receivedAt: input.receivedAt } : {}),
        scope: organizationId ?? 'tenant',
      },
      display: {
        fieldLabels: {
          requestedRight: 'Requested right',
          subject: 'Subject',
          controllerReference: 'Controller reference',
          receivedAt: 'Received at',
          scope: 'Organization scope',
        },
      },
    }
  },
  async handler(input, context): Promise<PrivacyMcpRecordRequestOutput> {
    if (context.mutationMode === 'deny') {
      throw new PrivacyRequestError('forbidden', 'MCP mutations are disabled in this deployment.', 403)
    }
    if (!context.tenantId) {
      throw new PrivacyRequestError('scope_forbidden', 'Tenant scope is required to record a privacy request.', 403)
    }

    const originatingRequesterId =
      context.auditCorrelation?.requestedByUserId ??
      context.requesterUserId ??
      context.apiKeyUserId ??
      context.userId ??
      null
    const executingActorId = context.userId ?? originatingRequesterId

    const isExecutorApiKey = Boolean(context.apiKeyId || context.principalApiKeyId)

    if (!authorizeFeatures(['privacy.requests.intake'], { grantedFeatures: context.userFeatures, unrestricted: context.isSuperAdmin && !isExecutorApiKey })) {
      throw new PrivacyRequestError('forbidden', 'Missing privacy.requests.intake permission.', 403)
    }

    const organizationId = input.organizationId !== undefined ? input.organizationId : (context.organizationId ?? null)
    const targetScope = { tenantId: context.tenantId, organizationId }

    // Resolve the executing actor's real RBAC scope — never synthesize allowedOrganizationIds from caller input.
    const liveExecutorAccess = await resolveActorCurrentAccess(context.container, {
      userId: executingActorId,
      tenantId: context.tenantId,
      organizationId: context.organizationId ?? null,
      isApiKey: isExecutorApiKey,
      requiredFeatures: ['privacy.requests.intake'],
    })

    const executorActor: DataExitSubjectActor = liveExecutorAccess ?? {
      userId: executingActorId,
      tenantId: context.tenantId,
      organizationId: context.organizationId ?? null,
      isSuperAdmin: context.isSuperAdmin && !isExecutorApiKey,
      features: context.userFeatures,
      allowedOrganizationIds: context.isSuperAdmin && !isExecutorApiKey
        ? null
        : (context.organizationId ? [context.organizationId] : []),
      isApiKey: isExecutorApiKey,
    }

    if (!authorizeFeatures(['privacy.requests.intake'], { grantedFeatures: executorActor.features, unrestricted: executorActor.isSuperAdmin && !executorActor.isApiKey })) {
      throw new PrivacyRequestError('forbidden', 'Executor no longer holds privacy.requests.intake.', 403)
    }
    if (!canActorAccessScope(executorActor, targetScope)) {
      throw new PrivacyRequestError('scope_forbidden', 'Executor is not authorized for the target organization scope.', 403)
    }
    if (
      organizationId === null &&
      !(executorActor.isSuperAdmin && !executorActor.isApiKey) &&
      !authorizeFeatures(['data_exit.export_tenant'], { grantedFeatures: executorActor.features, unrestricted: false })
    ) {
      throw new PrivacyRequestError('scope_forbidden', 'Tenant-wide privacy intake requires tenant-wide Data Exit entitlement.', 403)
    }

    // Re-check originating requester scope/permissions when executing on behalf of a pending approval.
    if (originatingRequesterId && originatingRequesterId !== executingActorId) {
      const requesterAccess = await resolveActorCurrentAccess(context.container, {
        userId: originatingRequesterId,
        tenantId: context.tenantId,
        organizationId: context.organizationId ?? null,
        isApiKey: Boolean(context.auditCorrelation?.apiKeyId),
        requiredFeatures: ['privacy.requests.intake'],
      })
      if (
        !requesterAccess ||
        !authorizeFeatures(['privacy.requests.intake'], {
          grantedFeatures: requesterAccess.features,
          unrestricted: requesterAccess.isSuperAdmin && !requesterAccess.isApiKey,
        })
      ) {
        throw new PrivacyRequestError('forbidden', 'Originating requester no longer holds privacy.requests.intake.', 403)
      }
      if (!canActorAccessScope(requesterAccess, targetScope)) {
        throw new PrivacyRequestError('scope_forbidden', 'Originating requester is not authorized for the target organization scope.', 403)
      }
      if (
        organizationId === null &&
        !(requesterAccess.isSuperAdmin && !requesterAccess.isApiKey) &&
        !authorizeFeatures(['data_exit.export_tenant'], { grantedFeatures: requesterAccess.features, unrestricted: false })
      ) {
        throw new PrivacyRequestError('scope_forbidden', 'Tenant-wide privacy intake requires tenant-wide Data Exit entitlement.', 403)
      }
    }

    const originCtx = context as McpContextWithOrigin
    const transport = originCtx.mcpTransport ?? 'unknown'
    const ipInfo = captureMcpOriginIp(originCtx.trustedOriginIp ?? null, transport)
    const hasApproval = Boolean(
      originCtx.approvedPendingActionId ||
      context.auditCorrelation?.pendingActionId ||
      (executingActorId && originatingRequesterId && executingActorId !== originatingRequesterId),
    )

    const service = context.container.resolve('privacyRequestService') as PrivacyRequestService
    const { request } = await service.createStaffRequest({
      actor: executorActor,
      tenantId: context.tenantId,
      organizationId,
      requestedRight: input.requestedRight,
      source: 'mcp',
      recorderActorKind: 'mcp',
      recordedByUserId: isValidUuid(originatingRequesterId) ? originatingRequesterId : null,
      approvedByUserId: hasApproval && isValidUuid(executingActorId) ? executingActorId : null,
      subjectRef: input.subjectRef ?? null,
      controllerReference: input.controllerReference ?? null,
      receivedAt: input.receivedAt ?? null,
      sourceIp: ipInfo.sourceIp,
      sourceIpAttribution: ipInfo.attribution,
      idempotencyKey: input.idempotencyKey,
      idempotencyActorKey: `mcp:${originatingRequesterId ?? 'unknown'}`,
    })

    return {
      id: request.id,
      recordId: request.id,
      receipt: request.receipt,
      state: request.state,
    }
  },
})

export const aiTools: AiToolDefinition[] = [
  recordPrivacyRequestTool as unknown as AiToolDefinition,
]

export default aiTools
