"use client"

import { runClientBulkOperation } from './clientBulkOperation'

export type BulkDeleteFailure = {
  id: string
  code: string | null
  message: string
}

export type BulkDeleteOutcome<T extends { id: string }> = {
  succeeded: T[]
  failures: BulkDeleteFailure[]
  /** True when an organization switch stopped the run before every row was deleted. */
  stopped?: boolean
}

export type BulkDeleteOptions = {
  fallbackErrorMessage?: string
  logTag?: string
  progress?: {
    jobId?: string
    jobType: string
    name: string
    description?: string | null
    meta?: Record<string, unknown> | null
  }
}

export async function runBulkDelete<T extends { id: string }>(
  rows: T[],
  deleteOne: (row: T) => Promise<void>,
  options?: BulkDeleteOptions,
): Promise<BulkDeleteOutcome<T>> {
  return runClientBulkOperation(rows, deleteOne, {
    kind: 'delete',
    fallbackErrorMessage: options?.fallbackErrorMessage ?? 'Delete failed',
    logTag: options?.logTag,
    progress: options?.progress,
  })
}

export type BulkDeleteFailureGroup = {
  key: string
  count: number
  sampleMessage: string
  ids: string[]
}

// Keyed by `code` when present so semantically identical failures collapse into
// one toast even if their message text varies (e.g. row-specific dependency
// counts). Falls back to the raw message when the server did not surface a code.
export function groupBulkDeleteFailures(
  failures: BulkDeleteFailure[],
): BulkDeleteFailureGroup[] {
  const buckets = new Map<string, BulkDeleteFailureGroup>()
  for (const failure of failures) {
    const key = failure.code || failure.message || 'unknown'
    const existing = buckets.get(key)
    if (existing) {
      existing.count += 1
      existing.ids.push(failure.id)
      continue
    }
    buckets.set(key, {
      key,
      count: 1,
      sampleMessage: failure.message,
      ids: [failure.id],
    })
  }
  return Array.from(buckets.values())
}
