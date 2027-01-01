import {
  serializePendingActionForClient,
  type SerializablePendingActionRow,
  type SerializedPendingAction,
} from '../pending-action-client'

function makeRow(
  overrides: Partial<SerializablePendingActionRow> = {},
): SerializablePendingActionRow {
  const base: SerializablePendingActionRow = {
    id: 'pa_123',
    agentId: 'catalog.merchandising_assistant',
    toolName: 'catalog.update_product',
    status: 'pending',
    fieldDiff: [{ field: 'title', before: 'Old', after: 'New' }],
    records: null,
    failedRecords: null,
    sideEffectsSummary: null,
    attachmentIds: [],
    targetEntityType: 'product',
    targetRecordId: 'prod_1',
    recordVersion: 'v1',
    queueMode: 'inline',
    executionResult: null,
    createdAt: new Date('2026-04-18T10:00:00.000Z'),
    expiresAt: new Date('2026-04-18T10:15:00.000Z'),
    resolvedAt: null,
    resolvedByUserId: null,
  }
  return { ...base, ...overrides }
}

describe('serializePendingActionForClient (Step 5.7)', () => {
  it('produces the full whitelist in the documented shape', () => {
    const row = makeRow()
    const out = serializePendingActionForClient(row)

    const expected: SerializedPendingAction = {
      id: 'pa_123',
      agentId: 'catalog.merchandising_assistant',
      toolName: 'catalog.update_product',
      operation: 'update',
      status: 'pending',
      fieldDiff: [{ field: 'title', before: 'Old', after: 'New' }],
      records: null,
      failedRecords: null,
      sideEffectsSummary: null,
      attachmentIds: [],
      targetEntityType: 'product',
      targetRecordId: 'prod_1',
      recordVersion: 'v1',
      queueMode: 'inline',
      executionResult: null,
      createdAt: '2026-04-18T10:00:00.000Z',
      expiresAt: '2026-04-18T10:15:00.000Z',
      resolvedAt: null,
      resolvedByUserId: null,
    }
    expect(out).toEqual(expected)
  })

  it('never exposes server-internal fields even when they exist on the row', () => {
    const row = {
      ...makeRow(),
      // Simulate the real MikroORM entity shape with internal fields present.
      normalizedInput: { secret: 'do-not-leak' },
      createdByUserId: 'user-1',
      idempotencyKey: 'idem_abc123',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    } as unknown as SerializablePendingActionRow

    const out = serializePendingActionForClient(row)

    expect(out).not.toHaveProperty('normalizedInput')
    expect(out).not.toHaveProperty('createdByUserId')
    expect(out).not.toHaveProperty('idempotencyKey')
    expect(out).not.toHaveProperty('tenantId')
    expect(out).not.toHaveProperty('organizationId')
  })

  it('keeps only safe repair context and inert input and stack placeholders from legacy failures', () => {
    const row = makeRow({
      status: 'failed',
      executionResult: {
        error: {
          code: 'validation_error',
          message: 'private error text',
          name: 'ZodError',
          details: {
            issues: [{
              code: 'invalid_type', path: ['items', 1, 'quantity'], expected: 'number',
              received: 'private value', message: 'private diagnostic',
            }],
            fieldErrors: { title: ['private detail'] },
            cause: { message: 'private cause' },
            debug: 'private diagnostic',
          },
          input: { title: 'private input' },
          stack: 'private stack',
        },
      },
    })
    const { executionResult } = serializePendingActionForClient(row)
    expect(executionResult?.error).toEqual({
      code: 'validation_error',
      name: 'ZodError',
      message: 'Tool input validation failed.',
      details: {
        issues: [{ code: 'invalid_type', path: ['items', 1, 'quantity'], expected: 'number', message: 'invalid_type' }],
        fieldErrors: { 'items.1.quantity': ['invalid_type'], title: ['validation_error'] },
      },
      input: {},
      stack: '',
    })
    expect(JSON.stringify(executionResult)).not.toContain('private')
    expect(row.executionResult?.error?.stack).toBe('private stack')
  })

  it('bounds validation lists and discards untrusted names, paths, codes and type hints', () => {
    const { executionResult } = serializePendingActionForClient(makeRow({
      executionResult: {
        error: {
          code: 'private error', name: 'private class', message: 'private error',
          details: {
            issues: Array.from({ length: 60 }, () => ({
              path: ['items', 'private@example.test'], code: 'private code',
              expected: 'private text', received: 'private value', message: 'private message',
            })),
            fieldErrors: { apiKey: ['private field'], 'values.constructor': ['private name'] },
          },
        },
      },
    }))
    expect(executionResult?.error).toMatchObject({ name: 'Error', code: 'handler_error' })
    expect(executionResult?.error?.details?.issues).toHaveLength(12)
    expect(executionResult?.error?.details?.issues?.[0]).toEqual({
      code: 'validation_error', message: 'validation_error', path: [],
    })
    expect(executionResult?.error?.details?.fieldErrors).toBeUndefined()
    expect(JSON.stringify(executionResult)).not.toContain('private')
  })

  it('keeps the exact whitelist of keys', () => {
    const row = makeRow()
    const out = serializePendingActionForClient(row)
    const keys = Object.keys(out).sort()
    expect(keys).toEqual(
      [
        'agentId',
        'attachmentIds',
        'createdAt',
        'executionResult',
        'expiresAt',
        'failedRecords',
        'fieldDiff',
        'id',
        'operation',
        'queueMode',
        'recordVersion',
        'records',
        'resolvedAt',
        'resolvedByUserId',
        'sideEffectsSummary',
        'status',
        'targetEntityType',
        'targetRecordId',
        'toolName',
      ].sort(),
    )
  })

  it('normalizes batch records + failedRecords and strips empty arrays', () => {
    const out = serializePendingActionForClient(
      makeRow({
        records: [
          {
            recordId: 'p_1',
            entityType: 'product',
            label: 'SKU 1',
            fieldDiff: [{ field: 'price', before: 10, after: 12 }],
            recordVersion: 'v1',
          },
        ],
        failedRecords: [],
      }),
    )
    expect(out.records).toHaveLength(1)
    expect(out.records?.[0]?.recordId).toBe('p_1')
    expect(out.failedRecords).toBeNull()
  })

  it('accepts ISO strings for Date fields (round-trip safety)', () => {
    const out = serializePendingActionForClient(
      makeRow({
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-01-01T00:10:00.000Z',
        resolvedAt: '2026-01-01T00:05:00.000Z',
      }),
    )
    expect(out.createdAt).toBe('2026-01-01T00:00:00.000Z')
    expect(out.expiresAt).toBe('2026-01-01T00:10:00.000Z')
    expect(out.resolvedAt).toBe('2026-01-01T00:05:00.000Z')
  })

  it('defaults queueMode to "inline" when absent', () => {
    const out = serializePendingActionForClient(
      makeRow({ queueMode: undefined as unknown as SerializablePendingActionRow['queueMode'] }),
    )
    expect(out.queueMode).toBe('inline')
  })

  it.each([
    {
      label: 'delete from normalizedInput.operation without leaking normalizedInput',
      row: {
        toolName: 'customers.manage_record_comment',
        normalizedInput: { operation: 'delete', commentId: 'c-1', secret: 'hidden' },
        fieldDiff: [{ field: 'body', before: 'Legacy comment', after: null }],
      },
      expected: 'delete',
    },
    {
      label: 'delete inferred from all-removed diff on multi-operation tool',
      row: {
        toolName: 'customers.manage_record_activity',
        fieldDiff: [{ field: 'subject', before: 'Intro call', after: null }],
      },
      expected: 'delete',
    },
    {
      label: 'create from normalizedInput.operation on manage_record_comment (does not match noun "record")',
      row: {
        toolName: 'customers.manage_record_comment',
        normalizedInput: { operation: 'create', personId: 'p-1', body: 'Hi' },
        fieldDiff: [{ field: 'body', before: null, after: 'Hi' }],
      },
      expected: 'create',
    },
    {
      label: 'update from normalizedInput.operation on manage_record_activity',
      row: {
        toolName: 'customers.manage_record_activity',
        normalizedInput: { operation: 'update', activityId: 'a-1', subject: 'Updated' },
        fieldDiff: [{ field: 'subject', before: 'Old', after: 'Updated' }],
      },
      expected: 'update',
    },
    {
      label: 'transfer from toolName',
      row: { toolName: 'attachments.transfer_record_attachments' },
      expected: 'transfer',
    },
    {
      label: 'reindex from toolName',
      row: { toolName: 'search_reindex' },
      expected: 'reindex',
    },
    {
      label: 'accept from toolName',
      row: { toolName: 'inbox_ops_accept_action' },
      expected: 'accept',
    },
    {
      label: 'create from privacy.record_request',
      row: { toolName: 'privacy.record_request' },
      expected: 'create',
    },
  ])('derives safe operation ($label)', ({ row, expected }) => {
    const out = serializePendingActionForClient(makeRow(row as Partial<SerializablePendingActionRow>))
    expect(out.operation).toBe(expected)
    expect(out).not.toHaveProperty('normalizedInput')
  })
})
