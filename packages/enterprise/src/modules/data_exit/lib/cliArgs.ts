import { parseArgs } from 'node:util'
import { z } from 'zod'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import {
  DATA_EXIT_DEFAULT_PART_SIZE_BYTES,
  DATA_EXIT_MAX_PART_SIZE_BYTES,
  DATA_EXIT_MIN_PART_SIZE_BYTES,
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
  mode: 'encrypted' | 'plain'
  includeFiles: boolean
  partSizeBytes: number
  moduleIds: string[] | null
  out: string | null
  store: boolean
  archivePassword: string | null
}

export function parseExportArgs(rest: string[]): ExportCliArgs {
  const { values } = parseArgs({
    args: rest,
    strict: true,
    allowPositionals: false,
    options: {
      tenant: { type: 'string' },
      organization: { type: 'string' },
      mode: { type: 'string' },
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
  const mode = z.enum(['encrypted', 'plain']).parse(values.mode ?? 'encrypted')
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
  return {
    tenantId,
    organizationId,
    mode,
    includeFiles: values['no-files'] !== true,
    partSizeBytes,
    moduleIds: moduleIds && moduleIds.length > 0 ? moduleIds : null,
    out: values.out ?? null,
    store: values.store === true,
    archivePassword,
  }
}
