import { defineAiTool } from '@open-mercato/shared/lib/ai/tool-definition'
import type { AiToolDefinition, McpToolContext } from '@open-mercato/shared/lib/ai/tool-types'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { DataExitSubjectActor } from '../../lib/data-exit-subject-contract'
import {
  privacyMcpRecordRequestSchema,
  type PrivacyMcpRecordRequestInput,
} from './data/validators'
import { resolveActorCurrentAccess } from './lib/access'
import { PrivacyRequestError } from './lib/errors'
import { captureMcpOriginIp } from './lib/ip'
import type { PrivacyRequestService } from './lib/requestService'

export type PrivacyMcpRecordRequestOutput = {
  id: string
  receipt: string
  state: string
}

type McpContextWithOrigin = McpToolContext & {
  trustedOriginIp?: string | null
  mcpTransport?: 'stdio' | 'http' | 'unknown'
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

    if (!authorizeFeatures(['privacy.requests.intake'], { grantedFeatures: context.userFeatures, unrestricted: context.isSuperAdmin && !context.apiKeyId })) {
      throw new PrivacyRequestError('forbidden', 'Missing privacy.requests.intake permission.', 403)
    }

    // Re-check originating requester scope/permissions when executing on behalf of a pending approval.
    const organizationId = input.organizationId !== undefined ? input.organizationId : (context.organizationId ?? null)
    const executorActor: DataExitSubjectActor = {
      userId: executingActorId,
      tenantId: context.tenantId,
      organizationId,
      isSuperAdmin: context.isSuperAdmin && !context.apiKeyId,
      features: context.userFeatures,
      allowedOrganizationIds: context.isSuperAdmin && !context.apiKeyId ? null : (organizationId ? [organizationId] : []),
      isApiKey: Boolean(context.apiKeyId),
    }

    if (originatingRequesterId && originatingRequesterId !== executingActorId) {
      const requesterAccess = await resolveActorCurrentAccess(context.container, {
        userId: originatingRequesterId,
        tenantId: context.tenantId,
        organizationId,
        isApiKey: false,
      })
      if (
        !requesterAccess ||
        !authorizeFeatures(['privacy.requests.intake'], { grantedFeatures: requesterAccess.features, unrestricted: requesterAccess.isSuperAdmin })
      ) {
        throw new PrivacyRequestError('forbidden', 'Originating requester no longer holds privacy.requests.intake.', 403)
      }
    }

    const originCtx = context as McpContextWithOrigin
    const ipInfo = captureMcpOriginIp(
      originCtx.trustedOriginIp ?? null,
      originCtx.mcpTransport ?? (context.channel === 'mcp' ? 'unknown' : 'stdio'),
    )

    const service = context.container.resolve('privacyRequestService') as PrivacyRequestService
    const { request } = await service.createStaffRequest({
      actor: executorActor,
      tenantId: context.tenantId,
      organizationId,
      requestedRight: input.requestedRight,
      source: 'mcp',
      recorderActorKind: 'mcp',
      recordedByUserId: originatingRequesterId,
      approvedByUserId:
        executingActorId && originatingRequesterId && executingActorId !== originatingRequesterId
          ? executingActorId
          : null,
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
      receipt: request.receipt,
      state: request.state,
    }
  },
})

export const aiTools: AiToolDefinition[] = [
  recordPrivacyRequestTool as unknown as AiToolDefinition,
]

export default aiTools
