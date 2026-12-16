/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import polish from '../../../../i18n/pl.json'
import { AdapterRow, SECRET_PLACEHOLDER, type OptionField } from '../AdapterRow'

jest.mock('@dnd-kit/sortable', () => ({
  useSortable: () => ({ attributes: {}, listeners: {}, setNodeRef: jest.fn(), transform: null, transition: undefined, isDragging: false }),
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => createTranslator(polish),
}))

const fields: OptionField[] = [
  { name: 'apiKey', kind: 'string', required: true, secret: true },
  { name: 'baseUrl', kind: 'string', required: false, secret: false },
  { name: 'searchDepth', kind: 'enum', required: false, secret: false, choices: ['basic', 'advanced'] },
  { name: 'includeContent', kind: 'boolean', required: false, secret: false },
  { name: 'timeoutMs', kind: 'number', required: false, secret: false },
  { name: 'customVendorField', kind: 'string', required: false, secret: false },
]

function openAdapter(onOption = jest.fn()) {
  render(<AdapterRow id="tavily" enabled weight={1}
    meta={{ id: 'tavily', kind: 'search', packageName: '@open-mercato/web-research-tavily', fields, options: {}, configured: true, configurationHint: null }}
    options={{ apiKey: SECRET_PLACEHOLDER, searchDepth: 'basic', includeContent: true, timeoutMs: 2000 }}
    onToggle={jest.fn()} onWeight={jest.fn()} onTimeout={jest.fn()} onMaxCalls={jest.fn()} onOption={onOption} />)
  fireEvent.click(screen.getByRole('button', { name: polish['agent_orchestrator.settings.webSearch.showConfig'] }))
  return onOption
}

describe('web-search adapter options', () => {
  it('associates Polish option labels with their controls and preserves external field fallbacks', () => {
    openAdapter()
    expect(screen.getByLabelText('Klucz API', { exact: false }).getAttribute('type')).toBe('password')
    expect(screen.getByLabelText('Bazowy adres URL')).toBeTruthy()
    expect(screen.getByLabelText('Głębokość wyszukiwania').getAttribute('role')).toBe('combobox')
    expect(screen.getByLabelText('Dołącz treść').getAttribute('role')).toBe('switch')
    expect(screen.getByLabelText('Limit czasu (ms)')).toBeTruthy()
    expect(screen.getByLabelText('Custom vendor field')).toBeTruthy()
  })

  it('keeps saved secrets masked while allowing a replacement through the existing option callback', () => {
    const onOption = openAdapter()
    const input = screen.getByLabelText('Klucz API', { exact: false }) as HTMLInputElement
    expect(input.value).toBe('')
    expect(input.placeholder).toBe(polish['agent_orchestrator.settings.webSearch.secretSaved'])
    fireEvent.change(input, { target: { value: 'disposable-test-replacement' } })
    expect(onOption).toHaveBeenCalledWith('apiKey', 'disposable-test-replacement')
  })
})
