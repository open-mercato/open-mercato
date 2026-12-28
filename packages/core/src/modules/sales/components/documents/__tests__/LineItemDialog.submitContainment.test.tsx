/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => {
  const spot = { triggerEvent: async () => ({ ok: true }) }
  return { useInjectionSpotEvents: () => spot }
})

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(async () => ({ ok: true, result: { items: [] } })),
  readScopedApiRequestHeaders: () => ({}),
  withScopedApiRequestHeaders: async (_headers: Record<string, string>, operation: () => Promise<unknown>) => operation(),
}))

jest.mock('@open-mercato/ui/hooks/useDialogKeyHandler', () => {
  const noop = () => {}
  return { useDialogKeyHandler: () => noop }
})

type ChildrenProps = { children?: React.ReactNode }

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ children }: ChildrenProps) => <div>{children}</div>,
  DialogContent: ({ children, ...props }: ChildrenProps & React.HTMLAttributes<HTMLDivElement>) => (
    <div {...props}>{children}</div>
  ),
  DialogHeader: ({ children }: ChildrenProps) => <div>{children}</div>,
  DialogTitle: ({ children }: ChildrenProps) => <h3>{children}</h3>,
}))

jest.mock('@open-mercato/ui/primitives/alert', () => ({
  Alert: ({ children }: ChildrenProps) => <div role="status">{children}</div>,
  AlertDescription: ({ children }: ChildrenProps) => <div>{children}</div>,
  AlertTitle: ({ children }: ChildrenProps) => <strong>{children}</strong>,
}))

jest.mock('@open-mercato/ui/primitives/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}))

jest.mock('@open-mercato/ui/primitives/select', () => ({
  __esModule: true,
  Select: ({ children }: ChildrenProps) => <div>{children}</div>,
  SelectTrigger: ({ children, ...props }: ChildrenProps & React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>{children}</button>
  ),
  SelectValue: ({ placeholder }: { placeholder?: React.ReactNode }) => <span>{placeholder ?? ''}</span>,
  SelectContent: ({ children }: ChildrenProps) => <div>{children}</div>,
  SelectItem: ({ children }: ChildrenProps) => <div>{children}</div>,
}))

const mockInnerSubmit = jest.fn()

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: () => (
    <form
      data-testid="inner-line-form"
      onSubmit={(event) => {
        event.preventDefault()
        mockInnerSubmit()
      }}
    >
      <button type="submit">Add item</button>
    </form>
  ),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (_key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : _key)
  return {
    useT: () => translate,
    useLocale: () => 'en-US',
  }
})

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => {
  const scope = { organizationId: 'org-1', tenantId: 'tenant-1' }
  return { useOrganizationScopeDetail: () => scope }
})

jest.mock('lucide-react', () => {
  const IconStub = () => null
  return {
    __esModule: true,
    Check: IconStub,
    DollarSign: IconStub,
    Loader2: IconStub,
    Search: IconStub,
    Settings: IconStub,
    X: IconStub,
  }
})

jest.mock('@open-mercato/core/modules/dictionaries/components/dictionaryAppearance', () => ({
  DictionaryValue: () => null,
  renderDictionaryIcon: () => null,
  renderDictionaryColor: () => null,
}))

import { LineItemDialog } from '../LineItemDialog'

describe('LineItemDialog submit containment (#9178)', () => {
  beforeEach(() => {
    mockInnerSubmit.mockClear()
  })

  it('stops inner form submit events from bubbling to an enclosing document form', () => {
    const outerSubmit = jest.fn((event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault()
    })

    render(
      <form onSubmit={outerSubmit}>
        <LineItemDialog
          open
          kind="order"
          currencyCode="PLN"
          organizationId="org-1"
          tenantId="tenant-1"
          onOpenChange={jest.fn()}
          onDraftSaved={jest.fn()}
        />
      </form>,
    )

    fireEvent.submit(screen.getByTestId('inner-line-form'))
    expect(mockInnerSubmit).toHaveBeenCalledTimes(1)
    expect(outerSubmit).not.toHaveBeenCalled()
  })
})
