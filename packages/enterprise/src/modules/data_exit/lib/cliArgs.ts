import { parseArgs } from 'node:util'
import { z } from 'zod'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import { DATA_EXIT_PROFILES, type DataExitProfile } from '@open-mercato/shared/modules/data-exit'
import {
  PRIVACY_ERASE_MODES,
  PRIVACY_HARD_DELETE_POLICIES,
  type PrivacyEraseMode,
  type PrivacyHardDeletePolicy,
  type PrivacyIdentifier,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  DATA_EXIT_DEFAULT_PART_SIZE_BYTES,
  DATA_EXIT_ERASURE_REASON_CODES,
  DATA_EXIT_ERASURE_REJECT_REASONS,
  DATA_EXIT_MAX_PART_SIZE_BYTES,
  DATA_EXIT_MIN_PART_SIZE_BYTES,
  type DataExitErasureReasonCode,
  type DataExitErasureRejectReason,
} from './constants'

const SIZE_PATTERN = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|kib|mib|gib)?$/i
const UNIT: Record<string, number> = {
  b: 1,
  kb: 1024,
  kib: 1024,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
}

export function parseSize(value: string): number {
  const match = SIZE_PATTERN.exec(value.trim())
  if (!match) throw new Error(`[internal] Invalid size "${value}"`)
  return Math.round(Number(match[1]) * UNIT[(match[2] ?? 'b').toLowerCase()])
}

export const partSizeSchema = z
  .number()
  .int()
  .min(DATA_EXIT_MIN_PART_SIZE_BYTES)
  .max(DATA_EXIT_MAX_PART_SIZE_BYTES)

export type ExportCliArgs = {
  tenantId: string
  organizationId: string | null
  actorUserId: string | null
  mode: 'encrypted' | 'plain'
  profile: DataExitProfile
  includeFiles: boolean
  partSizeBytes: number
  moduleIds: string[] | null
  out: string | null
  store: boolean
  archivePassword: string | null
}

type DataExitExportCliArgumentErrorCode =
  | 'profileUnavailable'
  | 'gdprReturnRequiresPlain'
  | 'conflictingModes'
  | 'missingTarget'
  | 'missingReviewedSubject'
  | 'missingPlanHash'
  | 'missingActor'
  | 'unresolvedTargets'

export class DataExitExportCliArgumentError extends Error {
  constructor(readonly code: DataExitExportCliArgumentErrorCode) {
    super(`data_exit.export.cli.${code}`)
  }
}

export function parseExportArgs(
  rest: string[],
  options: { requireArchivePassword?: boolean } = {},
): ExportCliArgs {
  const { values } = parseArgs({
    args: rest,
    strict: true,
    allowPositionals: false,
    options: {
      tenant: { type: 'string' },
      organization: { type: 'string' },
      actor: { type: 'string' },
      mode: { type: 'string' },
      profile: { type: 'string' },
      'no-files': { type: 'boolean' },
      'part-size': { type: 'string' },
      modules: { type: 'string' },
      out: { type: 'string' },
      store: { type: 'boolean' },
      'archive-password': { type: 'string' },
    },
  })
  const tenantId = z.string().uuid().parse(values.tenant)
  const organizationId = values.organization ? z.string().uuid().parse(values.organization) : null
  const actorUserId = values.actor ? z.string().uuid().parse(values.actor) : null
  const profile = z.enum(DATA_EXIT_PROFILES).parse(values.profile ?? 'standard')
  const mode = values.mode
    ? z.enum(['encrypted', 'plain']).parse(values.mode)
    : profile === 'gdpr_return'
      ? 'plain'
      : 'encrypted'
  if (profile === 'gdpr_return' && mode !== 'plain') {
    throw new DataExitExportCliArgumentError('gdprReturnRequiresPlain')
  }
  const partSizeBytes = partSizeSchema.parse(values['part-size'] ? parseSize(values['part-size']) : DATA_EXIT_DEFAULT_PART_SIZE_BYTES)
  const moduleIds = values.modules ? parseCommaSeparatedList(values.modules) : null
  const archivePassword = values['archive-password']
    ? z
        .string()
        .min(8)
        .max(128)
        .refine((value) => value.trim().length > 0, { message: 'Archive password cannot be blank.' })
        .parse(values['archive-password'])
    : null
  if (options.requireArchivePassword !== false && mode === 'plain' && !archivePassword) {
    throw new Error('Archive password (--archive-password) is required for plain (decrypted) exports.')
  }
  return {
    tenantId,
    organizationId,
    actorUserId,
    mode,
    profile,
    includeFiles: values['no-files'] !== true,
    partSizeBytes,
    moduleIds: moduleIds && moduleIds.length > 0 ? moduleIds : null,
    out: values.out ?? null,
    store: values.store === true,
    archivePassword,
  }
}

export function parseSubjectPair(raw: string): PrivacySubject {
  const trimmed = raw.trim()
  const lastColon = trimmed.lastIndexOf(':')
  if (lastColon <= 0 || lastColon === trimmed.length - 1) {
    throw new Error(`Invalid subject reference "${raw}". Expected <kind>:<id>, e.g. customers:person:<uuid>.`)
  }
  const kind = trimmed.slice(0, lastColon).trim()
  const id = trimmed.slice(lastColon + 1).trim()
  if (!kind || !id) {
    throw new Error(`Invalid subject reference "${raw}". Expected <kind>:<id>.`)
  }
  return { kind, id }
}

export function parseIdentifierPair(raw: string): PrivacyIdentifier {
  const trimmed = raw.trim()
  const firstColon = trimmed.indexOf(':')
  if (firstColon <= 0 || firstColon === trimmed.length - 1) {
    throw new Error(`Invalid identifier "${raw}". Expected <kind>:<value>, e.g. email:user@example.com.`)
  }
  const kind = trimmed.slice(0, firstColon).trim()
  const value = trimmed.slice(firstColon + 1).trim()
  if (!kind || !value) {
    throw new Error(`Invalid identifier "${raw}". Expected <kind>:<value>.`)
  }
  return { kind, value }
}

export type SubjectEraseCliArgs = {
  tenantId: string
  organizationId: string | null
  actorUserId: string | null
  mode: PrivacyEraseMode
  policy: PrivacyHardDeletePolicy
  subjects: PrivacySubject[]
  identifiers: PrivacyIdentifier[]
  subjectsFile: string | null
  apply: boolean
  planHash: string | null
  confirm: string | null
  reasonCode: DataExitErasureReasonCode
  rejectReasonCode: DataExitErasureRejectReason
  ticketRef: string | null
  out: string | null
  approvalPreviewRunId: string | null
  approveRunId: string | null
  rejectRunId: string | null
  retryRunId: string | null
  certificateRunId: string | null
}

type SubjectEraseCliArgumentErrorCode =
  | 'multipleRunActions'
  | 'missingMode'
  | 'missingTarget'
  | 'mixedTargetSources'
  | 'missingApplyConfirmation'
  | 'missingApprovalConfirmation'

export class SubjectEraseCliArgumentError extends Error {
  constructor(readonly code: SubjectEraseCliArgumentErrorCode) {
    super(`data_exit.erasure.cli.${code}`)
  }
}

export function parseSubjectEraseArgs(rest: string[]): SubjectEraseCliArgs {
  const { values } = parseArgs({
    args: rest,
    strict: true,
    allowPositionals: false,
    options: {
      tenant: { type: 'string' },
      organization: { type: 'string' },
      actor: { type: 'string' },
      mode: { type: 'string' },
      policy: { type: 'string' },
      subject: { type: 'string', multiple: true },
      identifier: { type: 'string', multiple: true },
      'subjects-file': { type: 'string' },
      apply: { type: 'boolean' },
      'plan-hash': { type: 'string' },
      confirm: { type: 'string' },
      'reason-code': { type: 'string' },
      'ticket-ref': { type: 'string' },
      out: { type: 'string' },
      'approval-preview': { type: 'string' },
      approve: { type: 'string' },
      reject: { type: 'string' },
      retry: { type: 'string' },
      certificate: { type: 'string' },
    },
  })

  const tenantId = z.string().uuid().parse(values.tenant)
  const organizationId = values.organization ? z.string().uuid().parse(values.organization) : null
  const actorUserId = values.actor ? z.string().uuid().parse(values.actor) : null
  const approvalPreviewRunId = values['approval-preview'] ? z.string().uuid().parse(values['approval-preview']) : null
  const approveRunId = values.approve ? z.string().uuid().parse(values.approve) : null
  const rejectRunId = values.reject ? z.string().uuid().parse(values.reject) : null
  const retryRunId = values.retry ? z.string().uuid().parse(values.retry) : null
  const certificateRunId = values.certificate ? z.string().uuid().parse(values.certificate) : null

  const runActionCount = [
    approvalPreviewRunId,
    approveRunId,
    rejectRunId,
    retryRunId,
    certificateRunId,
  ].filter(Boolean).length
  if (runActionCount > 1) {
    throw new SubjectEraseCliArgumentError('multipleRunActions')
  }

  const mode = values.mode
    ? z.enum(PRIVACY_ERASE_MODES).parse(values.mode)
    : ('anonymize' as PrivacyEraseMode)
  const policy = values.policy
    ? z.enum(PRIVACY_HARD_DELETE_POLICIES).parse(values.policy)
    : ('strict' as PrivacyHardDeletePolicy)

  const subjects = (values.subject ?? []).map(parseSubjectPair)
  const identifiers = (values.identifier ?? []).map(parseIdentifierPair)
  const subjectsFile = values['subjects-file'] ?? null
  const apply = values.apply === true
  const planHash = values['plan-hash'] ?? null
  const confirm = values.confirm ?? null
  const ticketRef = values['ticket-ref']
    ? z.string().trim().regex(/^[A-Za-z0-9._-]{1,64}$/).parse(values['ticket-ref'])
    : null

  const reasonCode = rejectRunId
    ? ('dsr_art17_request' as DataExitErasureReasonCode)
    : values['reason-code']
      ? z.enum(DATA_EXIT_ERASURE_REASON_CODES).parse(values['reason-code'])
      : ('dsr_art17_request' as DataExitErasureReasonCode)

  const rejectReasonCode = rejectRunId && values['reason-code']
    ? z.enum(DATA_EXIT_ERASURE_REJECT_REASONS).parse(values['reason-code'])
    : ('other' as DataExitErasureRejectReason)

  if (runActionCount === 0) {
    if (!values.mode) {
      throw new SubjectEraseCliArgumentError('missingMode')
    }
    if (subjects.length === 0 && identifiers.length === 0 && !subjectsFile) {
      throw new SubjectEraseCliArgumentError('missingTarget')
    }
    if (subjectsFile && (subjects.length > 0 || identifiers.length > 0)) {
      throw new SubjectEraseCliArgumentError('mixedTargetSources')
    }
    if (apply && (!planHash || !confirm)) {
      throw new SubjectEraseCliArgumentError('missingApplyConfirmation')
    }
  }

  if (approveRunId && (!planHash || !confirm)) {
    throw new SubjectEraseCliArgumentError('missingApprovalConfirmation')
  }

  return {
    tenantId,
    organizationId,
    actorUserId,
    mode,
    policy,
    subjects,
    identifiers,
    subjectsFile,
    apply,
    planHash,
    confirm,
    reasonCode,
    rejectReasonCode,
    ticketRef,
    out: values.out ?? null,
    approvalPreviewRunId,
    approveRunId,
    rejectRunId,
    retryRunId,
    certificateRunId,
  }
}

export type SubjectExportCliArgs = {
  tenantId: string
  organizationId: string | null
  actorUserId: string
  subjects: PrivacySubject[]
  identifiers: PrivacyIdentifier[]
  preview: boolean
  apply: boolean
  planHash: string | null
  statusRunId: string | null
  includeFiles: boolean
  archivePassword: string | null
  partSizeBytes: number
}

export function parseSubjectExportArgs(rest: string[]): SubjectExportCliArgs {
  const { values } = parseArgs({
    args: rest,
    strict: true,
    allowPositionals: false,
    options: {
      tenant: { type: 'string' },
      organization: { type: 'string' },
      actor: { type: 'string' },
      subject: { type: 'string', multiple: true },
      identifier: { type: 'string', multiple: true },
      preview: { type: 'boolean' },
      apply: { type: 'boolean' },
      'plan-hash': { type: 'string' },
      status: { type: 'string' },
      'no-files': { type: 'boolean' },
      'archive-password': { type: 'string' },
      'part-size': { type: 'string' },
    },
  })
  const tenantId = z.string().uuid().parse(values.tenant)
  const organizationId = values.organization ? z.string().uuid().parse(values.organization) : null
  const actorUserId = values.actor ? z.string().uuid().parse(values.actor) : 'cli-operator'
  const subjects = (values.subject ?? []).map(parseSubjectPair)
  const identifiers = (values.identifier ?? []).map(parseIdentifierPair)
  const preview = values.preview === true
  const apply = values.apply === true
  const planHash = values['plan-hash'] ?? null
  const statusRunId = values.status ? z.string().uuid().parse(values.status) : null

  if (preview && apply) throw new DataExitExportCliArgumentError('conflictingModes')

  if (!statusRunId) {
    if (subjects.length === 0 && identifiers.length === 0) {
      throw new DataExitExportCliArgumentError('missingTarget')
    }
    if (apply) {
      if (subjects.length === 0) {
        throw new DataExitExportCliArgumentError('missingReviewedSubject')
      }
      if (!planHash) {
        throw new DataExitExportCliArgumentError('missingPlanHash')
      }
      if (!values.actor) throw new DataExitExportCliArgumentError('missingActor')
    }
  }

  if (!statusRunId && !preview && subjects.length === 0) {
    throw new DataExitExportCliArgumentError('unresolvedTargets')
  }

  const partSizeBytes = partSizeSchema.parse(
    values['part-size'] ? parseSize(values['part-size']) : DATA_EXIT_DEFAULT_PART_SIZE_BYTES,
  )
  const archivePassword = values['archive-password']
    ? z
        .string()
        .min(8)
        .max(128)
        .refine((v) => v.trim().length > 0, { message: 'Archive password cannot be blank.' })
        .parse(values['archive-password'])
    : null
  return {
    tenantId,
    organizationId,
    actorUserId,
    subjects,
    identifiers,
    preview,
    apply,
    planHash,
    statusRunId,
    includeFiles: values['no-files'] !== true,
    archivePassword,
    partSizeBytes,
  }
}
