import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { buildOptimisticLockConflictBody } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  CONTACT_POINT_DUPLICATE_CODE,
  CONTACT_POINT_LIMIT_CODE,
  CONTACT_POINT_PRIMARY_INVARIANT_CODE,
  CONTACT_POINT_RECONCILIATION_REQUIRED_CODE,
  CONTACT_POINT_TARGET_MISMATCH_CODE,
  CONTACT_POINT_UNREADABLE_CODE,
  type ContactPointKind,
} from './constants'

async function message(key: string) {
  const { translate } = await resolveTranslations()
  return translate(`customers.contactPoints.errors.${key}`)
}

export async function contactPointNotFound() {
  return notFound(await message('notFound'))
}

export async function contactPointInvalidValue() {
  const error = await message('invalidValue')
  return new CrudHttpError(422, { error, fieldErrors: { value: error } })
}

export async function contactPointInvalidType() {
  const error = await message('invalidType')
  return new CrudHttpError(422, { error, fieldErrors: { type: error } })
}

export async function contactPointLimit() {
  return new CrudHttpError(422, { error: await message('limit'), code: CONTACT_POINT_LIMIT_CODE })
}

export async function contactPointDuplicate() {
  return new CrudHttpError(409, { error: await message('duplicate'), code: CONTACT_POINT_DUPLICATE_CODE })
}

export async function contactPointReconciliationRequired(kind: ContactPointKind) {
  return new CrudHttpError(409, {
    error: await message('reconciliationRequired'),
    code: CONTACT_POINT_RECONCILIATION_REQUIRED_CODE,
    kind,
  })
}

export async function contactPointTargetMismatch() {
  return new CrudHttpError(409, { error: await message('targetMismatch'), code: CONTACT_POINT_TARGET_MISMATCH_CODE })
}

export function contactPointVersionConflict(current: Date | string, expected: Date | string) {
  return new CrudHttpError(409, buildOptimisticLockConflictBody(
    current instanceof Date ? current.toISOString() : current,
    expected instanceof Date ? expected.toISOString() : expected,
  ))
}

export async function contactPointReplayConflict() {
  return new CrudHttpError(409, { error: await message('replayConflict') })
}

export async function contactPointUnreadable() {
  return new CrudHttpError(500, { error: await message('unreadable'), code: CONTACT_POINT_UNREADABLE_CODE })
}

export async function contactPointPrimaryInvariant() {
  return new CrudHttpError(500, { error: await message('primaryInvariant'), code: CONTACT_POINT_PRIMARY_INVARIANT_CODE })
}

type ReportContext = {
  tenantId?: string
  organizationId?: string
  entityId?: string
  contactPointId?: string
  kind?: ContactPointKind
}

const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const ERROR_CODE_PATTERN = /^[A-Z0-9_]{2,32}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function valueFreeErrorFields(error: unknown): { errorName: string; errorCode?: string } {
  const errorName = error instanceof Error && ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error'
  const errorCode = [error, isRecord(error) ? error.cause : undefined]
    .flatMap((source) => isRecord(source) ? [source.code, source.sqlState] : [])
    .find((value): value is string => typeof value === 'string' && ERROR_CODE_PATTERN.test(value))
  return errorCode ? { errorName, errorCode } : { errorName }
}

function reportFailure(code: string, error: unknown, context: ReportContext) {
  const { tenantId, organizationId, entityId, contactPointId, kind } = context
  const cause = error instanceof TypeError ? 'TypeError' : 'Error'
  reportTelemetryError(new Error(`[internal] ${code} (${cause})`), {
    module: 'customers',
    code,
    attributes: { tenantId, organizationId, entityId, contactPointId, kind, ...valueFreeErrorFields(error) },
  })
}

export function reportContactPointAuthorizationFailure(error: unknown, context: ReportContext) {
  reportFailure('customers.contact_point_authorization_failed', error, context)
}

export function reportContactPointUnreadable(error: unknown, context: ReportContext) {
  reportFailure('customers.contact_point_unreadable', error, context)
}

export function reportContactPointPrimaryInvariant(error: unknown, context: ReportContext) {
  reportFailure('customers.contact_point_primary_invariant', error, context)
}
