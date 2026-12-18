import { readMaintenanceBatches, writeMaintenanceRow, verifyMaintenanceBatch, MAINTENANCE_BATCH_SIZE } from '../lib/rotation-maintenance'

const scope = { tenantId: 'tenant-a', organizationId: null }
describe('bounded scoped maintenance', () => {
  test('walks every component of a composite key across batches', async () => {
    const first = Array.from({ length: MAINTENANCE_BATCH_SIZE }, (_, n) => ({ shard: 'a', id: n }))
    const execute = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(first).mockResolvedValueOnce([{ shard: 'b', id: 0 }])
    const batches = []
    for await (const rows of readMaintenanceBatches({ execute }, '"records"', ['value'], ['shard', 'id'], scope)) batches.push(rows)
    expect(batches.flat()).toHaveLength(MAINTENANCE_BATCH_SIZE + 1)
    expect(execute.mock.calls[2][0]).toContain('(maintenance_rows."shard", maintenance_rows."id") > (?, ?)')
    expect(execute.mock.calls[2][1]).toEqual(['tenant-a', null, 'a', MAINTENANCE_BATCH_SIZE - 1])
  })
  test('refuses oversized data before fetching row contents', async () => {
    const execute = jest.fn().mockResolvedValue([{ oversized: 1 }])
    await expect((async () => { for await (const _rows of readMaintenanceBatches({ execute }, '"records"', ['value'], ['id'], scope)) {} })()).rejects.toThrow('byte limit')
    expect(execute).toHaveBeenCalledTimes(1)
  })
  test('applies storage filters to the size preflight and every resumed page', async () => {
    const execute = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'next' }])
    for await (const _batch of readMaintenanceBatches(
      { execute }, '"module_configs"', ['value_json'], ['id'], scope, 8, ['previous'],
      { module_id: 'agent_orchestrator', name: 'web_search' },
    )) {}
    expect(execute.mock.calls[0][0]).toContain('AND "module_id" = ? AND "name" = ? AND octet_length')
    expect(execute.mock.calls[0][1].slice(0, 4)).toEqual(['tenant-a', null, 'agent_orchestrator', 'web_search'])
    expect(execute.mock.calls[1][0]).toContain('AND "module_id" = ? AND "name" = ? AND (maintenance_rows."id") > (?)')
    expect(execute.mock.calls[1][1]).toEqual(['tenant-a', null, 'agent_orchestrator', 'web_search', 'previous'])
  })
  test('protected writes read committed values back and reject persistence-side changes', async () => {
    const execute = jest.fn().mockResolvedValueOnce([{ id: 1 }]).mockResolvedValueOnce([])
    await expect(writeMaintenanceRow({ execute }, '"records"', ['id'], { id: 1, value: 'before' }, { value: 'after' }, scope, true)).rejects.toThrow('readback')
    expect(execute.mock.calls[1][0]).toContain('SELECT "id" FROM "records"')
    expect(execute.mock.calls[1][1]).toEqual([1, 'tenant-a', null, 'after'])
  })
  test('protected callers can select a preflight-proven bounded batch while invalid limits refuse', async () => {
    const execute = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 1 }])
    for await (const _batch of readMaintenanceBatches({ execute }, '"records"', ['value'], ['id'], scope, 45)) {}
    expect(execute.mock.calls[1][0]).toContain('LIMIT 45')
    await expect((async () => { for await (const _batch of readMaintenanceBatches({ execute }, '"records"', ['value'], ['id'], scope, 501)) {} })()).rejects.toThrow('batch size')
  })
  test('one committed readback checks the complete batch and refuses an omitted row', async () => {
    const execute = jest.fn().mockResolvedValueOnce([{ verified: '2' }]).mockResolvedValueOnce([{ verified: '1' }])
    const writes = [{ row: { id: 1 }, updates: { value: 'first' } }, { row: { id: 2 }, updates: { value: 'second' } }]
    await verifyMaintenanceBatch({ execute }, '"records"', ['id'], writes, scope)
    expect(execute.mock.calls[0][1]).toEqual(['tenant-a', null, 1, 2, 1, 'first', 2, 'second'])
    await expect(verifyMaintenanceBatch({ execute }, '"records"', ['id'], writes, scope)).rejects.toThrow('batch')
  })
  test('scoped compare-and-swap includes complete identity and previous values', async () => {
    const execute = jest.fn().mockResolvedValue([{ id: 1 }])
    await writeMaintenanceRow({ execute }, '"records"', ['shard', 'id'], { shard: 's', id: 1, value: 'before' }, { value: 'after' }, scope)
    expect(execute.mock.calls[0][0]).toContain('"shard" = ? AND "id" = ? AND tenant_id = ?')
    expect(execute.mock.calls[0][1]).toEqual(['after', 's', 1, 'tenant-a', null, 'before'])
    execute.mockResolvedValue([])
    await expect(writeMaintenanceRow({ execute }, '"records"', ['id'], { id: 1, value: 'before' }, { value: 'after' }, scope)).rejects.toThrow('changed concurrently')
  })
  test('resumes from exact composite text values while ordering native base columns', async () => {
    const execute=jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{shard:'9007199254740993',id:'2026-01-01 01:02:03.123456+00'}])
    const after=['9007199254740992','2026-01-01 01:02:03.000001+00']
    for await(const _batch of readMaintenanceBatches({execute},'"records"',['value'],['shard','id'],scope,8,after)) {}
    expect(execute.mock.calls[1][0]).toContain('maintenance_rows."id"::text AS "id"')
    expect(execute.mock.calls[1][0]).toContain('ORDER BY maintenance_rows."shard", maintenance_rows."id"')
    expect(execute.mock.calls[1][1]).toEqual(['tenant-a',null,...after])
  })
  test('invalid resume identity shape refuses before fetching rows', async()=>{
    const execute=jest.fn().mockResolvedValue([])
    await expect((async()=>{for await(const _batch of readMaintenanceBatches({execute},'"records"',['value'],['shard','id'],scope,8,['only-one'])){}})()).rejects.toThrow('resume cursor')
    expect(execute).toHaveBeenCalledTimes(1)
  })
  test('omits organization predicate for tenant-only tables and rejects organization-scoped requests', async () => {
    const tenantOnlyScope = { tenantId: 'tenant-a', organizationId: null, withoutOrganizationColumn: true as const }
    const execute = jest.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 1, value: 'before' }])
      .mockResolvedValueOnce([{ id: 1 }])
      .mockResolvedValueOnce([{ id: 1 }])
      .mockResolvedValueOnce([{ verified: '1' }])
    for await (const _batch of readMaintenanceBatches({ execute }, '"consent_subjects"', ['value'], ['id'], tenantOnlyScope)) {}
    expect(execute.mock.calls[0][0]).not.toContain('organization_id')
    expect(execute.mock.calls[0][1]).toEqual(['tenant-a', 1024 * 1024])
    expect(execute.mock.calls[1][0]).not.toContain('organization_id')
    expect(execute.mock.calls[1][1]).toEqual(['tenant-a'])

    await writeMaintenanceRow({ execute }, '"consent_subjects"', ['id'], { id: 1, value: 'before' }, { value: 'after' }, tenantOnlyScope, true)
    expect(execute.mock.calls[2][0]).not.toContain('organization_id')
    expect(execute.mock.calls[2][1]).toEqual(['after', 1, 'tenant-a', 'before'])
    expect(execute.mock.calls[3][0]).not.toContain('organization_id')
    expect(execute.mock.calls[3][1]).toEqual([1, 'tenant-a', 'after'])

    await verifyMaintenanceBatch({ execute }, '"consent_subjects"', ['id'], [{ row: { id: 1 }, updates: { value: 'after' } }], tenantOnlyScope)
    expect(execute.mock.calls[4][0]).not.toContain('organization_id')
    expect(execute.mock.calls[4][1]).toEqual(['tenant-a', 1, 1, 'after'])

    const badScope = { tenantId: 'tenant-a', organizationId: 'org-a', withoutOrganizationColumn: true as const }
    await expect((async () => { for await (const _batch of readMaintenanceBatches({ execute }, '"consent_subjects"', ['value'], ['id'], badScope)) {} })()).rejects.toThrow('without an organization column')
    await expect(writeMaintenanceRow({ execute }, '"consent_subjects"', ['id'], { id: 1, value: 'before' }, { value: 'after' }, badScope)).rejects.toThrow('without an organization column')
    await expect(verifyMaintenanceBatch({ execute }, '"consent_subjects"', ['id'], [{ row: { id: 1 }, updates: { value: 'after' } }], badScope)).rejects.toThrow('without an organization column')
  })

})
