import type { CommandReplayAuthorizationArgs } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { assertAvailabilityWriteAccess } from '../api/access'

type Subject = { subjectType: string; subjectId: string; requiresUnavailability: boolean }

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function subjectsFrom(value: unknown): Subject[] {
  if (Array.isArray(value)) return value.flatMap(subjectsFrom)
  const record = asRecord(value)
  if (!record) return []
  if (Array.isArray(record.before) || Array.isArray(record.after)) {
    return [...subjectsFrom(record.before), ...subjectsFrom(record.after)]
  }
  if (typeof record.subjectType !== 'string' || typeof record.subjectId !== 'string') return []
  return [{
    subjectType: record.subjectType,
    subjectId: record.subjectId,
    requiresUnavailability: record.kind === 'unavailability' || record.isAvailable === false,
  }]
}

export async function authorizePlannerAvailabilityReplay({ ctx, logEntry }: CommandReplayAuthorizationArgs<unknown>): Promise<void> {
  const payload = asRecord(logEntry.commandPayload)
  const subjects = [
    ...subjectsFrom(logEntry.snapshotBefore),
    ...subjectsFrom(logEntry.snapshotAfter),
    ...subjectsFrom(payload?.__redoInput),
  ]
  if (subjects.length === 0) {
    throw new CrudHttpError(403, { error: 'Replay authorization requirements are unavailable' })
  }
  const seen = new Set<string>()
  for (const subject of subjects) {
    const key = `${subject.subjectType}:${subject.subjectId}:${subject.requiresUnavailability}`
    if (seen.has(key)) continue
    seen.add(key)
    await assertAvailabilityWriteAccess(
      {
        container: ctx.container,
        auth: ctx.auth as Parameters<typeof assertAvailabilityWriteAccess>[0]['auth'],
        selectedOrganizationId: logEntry.organizationId ?? null,
      },
      subject,
      (_key, fallback) => fallback ?? 'Unauthorized',
    )
  }
}
