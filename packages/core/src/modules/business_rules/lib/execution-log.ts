export type SerializedRuleSummary = {
  id: string
  ruleId: string
  ruleName: string
  ruleType: string
  entityType: string
}

export function extractLogEventType(inputContext: unknown): string | null {
  if (!inputContext || typeof inputContext !== 'object' || Array.isArray(inputContext)) {
    return null
  }
  const eventType = (inputContext as Record<string, unknown>).eventType
  if (typeof eventType !== 'string') {
    return null
  }
  const trimmed = eventType.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function serializeLogRule(
  rule: Partial<SerializedRuleSummary> | null | undefined,
): SerializedRuleSummary | null {
  if (!rule || typeof rule.id !== 'string' || rule.id.length === 0) {
    return null
  }
  return {
    id: rule.id,
    ruleId: rule.ruleId ?? '',
    ruleName: rule.ruleName ?? '',
    ruleType: rule.ruleType ?? '',
    entityType: rule.entityType ?? '',
  }
}
