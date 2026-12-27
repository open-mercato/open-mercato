export type OutboundPolicyRecipientRole = 'to' | 'cc' | 'bcc' | 'target'

export type OutboundPolicyRecipient = {
  destination: string
  role: OutboundPolicyRecipientRole
  inputIndex?: number
  personId?: string | null
}

export type OutboundPolicyReasonCode =
  | 'SUPPRESSED_GLOBAL'
  | 'SUPPRESSED_CHANNEL'
  | 'POLICY_UNAVAILABLE'
  | 'RECIPIENT_UNRESOLVED'
  | 'ALLOWED'

export type OutboundPolicyDecisionRef = {
  policyId: string
  resourceKind: string
  resourceId: string
  updatedAt: string | null
}

export type OutboundPolicyRecipientDecision = {
  role: OutboundPolicyRecipientRole
  inputIndex: number
  reasonCode: Exclude<OutboundPolicyReasonCode, 'ALLOWED'>
}

export type OutboundPolicyObjectRef = {
  entityModule: string
  entityType: string
  entityId: string
}

export type OutboundPolicyContext = {
  version: 1
  channel?: string
  /** Server-side start of the final conversation review. Preserved across delivery attempts. */
  stopOnReplySince?: string
  personId?: string | null
  personIds?: string[]
  objects?: OutboundPolicyObjectRef[]
  recipients?: Array<{
    role: OutboundPolicyRecipientRole
    inputIndex: number
    personId?: string | null
    destinationSnapshot?: string | null
  }>
}

export type OutboundPolicyContainerLike = {
  resolve: <T = unknown>(name: string) => T
}

export type OutboundPolicyEvaluateInput = {
  tenantId: string
  organizationId: string | null
  senderUserId?: string | null
  messageId?: string | null
  channel?: string
  recipients: OutboundPolicyRecipient[]
  requiredPolicyIds?: string[]
  policyContext?: OutboundPolicyContext | null
  container?: OutboundPolicyContainerLike
}

export type OutboundPolicyDecision = {
  allowed: boolean
  reasonCode: OutboundPolicyReasonCode
  evaluatedAt: string
  decisionRefs: OutboundPolicyDecisionRef[]
  deniedRecipients?: OutboundPolicyRecipientDecision[]
  errorMessage?: string
}

export type OutboundPolicyDefinition = {
  id: string
  evaluate: (input: OutboundPolicyEvaluateInput) => Promise<OutboundPolicyDecision>
}

export function defaultOutboundDenialMessage(reasonCode: Exclude<OutboundPolicyReasonCode, 'ALLOWED'>): string {
  switch (reasonCode) {
    case 'SUPPRESSED_GLOBAL':
      return 'Recipient is marked Do Not Contact; outbound outreach is suppressed.'
    case 'SUPPRESSED_CHANNEL':
      return 'Recipient is marked Do Not Email; email outreach is suppressed.'
    case 'RECIPIENT_UNRESOLVED':
      return 'Outbound outreach recipient scope could not be resolved.'
    case 'POLICY_UNAVAILABLE':
      return 'Outbound outreach suppression policy is unavailable; delivery blocked.'
  }
}
