/** @jest-environment jsdom */
import { renderHook } from '@testing-library/react'
import {
  buildRecordAccessState,
  readRecordAccessMeta,
  stripRecordAccessMeta,
  useRecordAccess,
  withRecordAccessMeta,
} from '../useRecordAccess'
import { applyRecordAccessToGroups, omitRecordAccessRestrictedValues } from '../crudFormAccess'
import { collectAccessHiddenColumnIds } from '../dataTableAccess'

describe('useRecordAccess', () => {
  it('treats a record without _access as fully editable', () => {
    const { result } = renderHook(() => useRecordAccess({ id: '1', name: 'Ada' }))
    expect(result.current.hasAccessMeta).toBe(false)
    expect(result.current.canEdit).toBe(true)
    expect(result.current.levelOf('name')).toBe('editable')
    expect(result.current.isHidden('name')).toBe(false)
    expect(result.current.isReadOnly('name')).toBe(false)
    expect(result.current.isMasked('name')).toBe(false)
  })

  it('handles null and undefined records', () => {
    expect(renderHook(() => useRecordAccess(null)).result.current.canEdit).toBe(true)
    expect(renderHook(() => useRecordAccess(undefined)).result.current.hasAccessMeta).toBe(false)
  })

  it('reports field levels and canEdit from _access', () => {
    const record = {
      id: '1',
      _access: { canEdit: false, fields: { email: 'masked', salary: 'hidden', phone: 'read_only', name: 'editable' } },
    }
    const { result } = renderHook(() => useRecordAccess(record))
    expect(result.current.hasAccessMeta).toBe(true)
    expect(result.current.canEdit).toBe(false)
    expect(result.current.isMasked('email')).toBe(true)
    expect(result.current.isReadOnly('email')).toBe(true)
    expect(result.current.isHidden('salary')).toBe(true)
    expect(result.current.isReadOnly('phone')).toBe(true)
    expect(result.current.isMasked('phone')).toBe(false)
    expect(result.current.levelOf('name')).toBe('editable')
    expect(result.current.levelOf('unknown')).toBe('editable')
  })

  it('keeps a stable state while _access is unchanged', () => {
    const access = { canEdit: true, fields: { email: 'masked' } }
    const { result, rerender } = renderHook(({ record }) => useRecordAccess(record), {
      initialProps: { record: { id: '1', _access: access } as Record<string, unknown> },
    })
    const first = result.current
    rerender({ record: { id: '1', name: 'changed', _access: access } })
    expect(result.current).toBe(first)
  })

  it('ignores malformed access metadata', () => {
    expect(readRecordAccessMeta({ _access: 'nope' })).toBeNull()
    expect(readRecordAccessMeta({ _access: { canEdit: 'yes', fields: { email: 'secret' } } })).toEqual({ fields: {} })
    expect(buildRecordAccessState({ _access: { fields: { email: 'bogus' } } }).levelOf('email')).toBe('editable')
  })

  it('strips and forwards _access', () => {
    const values = { name: 'Ada' }
    expect(stripRecordAccessMeta(values)).toBe(values)
    expect(stripRecordAccessMeta({ name: 'Ada', _access: { canEdit: false } })).toEqual({ name: 'Ada' })
    expect(withRecordAccessMeta(values, { id: '1' })).toBe(values)
    expect(withRecordAccessMeta(values, { _access: { canEdit: false } })).toEqual({ name: 'Ada', _access: { canEdit: false } })
  })

  it('omits masked and hidden values from submit payloads', () => {
    expect(
      omitRecordAccessRestrictedValues(
        { name: 'Ada', email: '***', salary: '1', phone: '5', _access: { fields: {} } },
        { fields: { email: 'masked', salary: 'hidden', phone: 'read_only' } },
      ),
    ).toEqual({ name: 'Ada', phone: '5' })
  })

  it('drops groups left empty by hidden fields', () => {
    const groups = [
      { id: 'a', fields: ['name'] },
      { id: 'b', fields: ['salary'] },
      { id: 'c', fields: ['salary'], component: () => null },
      { id: 'd', kind: 'customFields' as const },
    ]
    const next = applyRecordAccessToGroups(groups, { fields: { salary: 'hidden' } })
    expect(next?.map((group) => group.id)).toEqual(['a', 'c', 'd'])
    expect(applyRecordAccessToGroups(groups, null)).toBe(groups)
  })

  it('hides a column only when every row marks it hidden', () => {
    const columns = [{ accessorKey: 'name' }, { accessorKey: 'salary' }]
    expect(collectAccessHiddenColumnIds([
      { _access: { fields: { salary: 'hidden' } } },
      { _access: { fields: { salary: 'hidden' } } },
    ], columns)).toEqual(['salary'])
    expect(collectAccessHiddenColumnIds([
      { _access: { fields: { salary: 'hidden' } } },
      { _access: { fields: { salary: 'masked' } } },
    ], columns)).toEqual([])
    expect(collectAccessHiddenColumnIds([{ name: 'x' }], columns)).toEqual([])
    expect(collectAccessHiddenColumnIds([], columns)).toEqual([])
  })
})
