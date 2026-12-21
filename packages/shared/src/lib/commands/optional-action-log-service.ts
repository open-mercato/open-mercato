type OptionalActionLogService = {
  log: (input: {
    tenantId?: string | null
    organizationId?: string | null
    actorUserId?: string | null
    commandId: string
    actionLabel?: string | null
    resourceKind?: string | null
    resourceId?: string | null
    context?: Record<string, unknown> | null
  }) => Promise<unknown>
}

export function resolveOptionalActionLogService(
  container: { hasRegistration?: (name: string) => boolean; resolve: (name: string) => unknown },
): OptionalActionLogService | null {
  try {
    if (typeof container.hasRegistration === 'function' && !container.hasRegistration('actionLogService')) {
      return null
    }
    const candidate = container.resolve('actionLogService') as OptionalActionLogService | null | undefined
    return candidate && typeof candidate.log === 'function' ? candidate : null
  } catch {
    return null
  }
}
