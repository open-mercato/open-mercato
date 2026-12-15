/** @jest-environment jsdom */

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PageBody: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  useAppEvent: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false }),
}))

jest.mock('@open-mercato/ui/backend/injection/useInjectedMenuItems', () => ({
  useInjectedMenuItems: () => ({
    items: [
      {
        id: 'example-todos-shortcut',
        labelKey: 'example.menu.todosShortcut',
        href: '/backend/todos',
      },
      {
        id: 'example-quick-add-todo',
        labelKey: 'example.menu.quickAddTodo',
        href: '/backend/todos/create',
      },
    ],
    isLoading: false,
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string) => key,
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: ({
    title,
    titleHeadingLevel,
  }: {
    title: React.ReactNode
    titleHeadingLevel: 1 | 2 | 3
  }) => {
    const Heading = `h${titleHeadingLevel}` as const
    return <Heading>{title}</Heading>
  },
}))

import * as React from 'react'
import { render, screen } from '@testing-library/react'
import UmesHandlersPage from '../page'

describe('UmesHandlersPage narrow viewport overflow containment', () => {
  it('applies min-w-0 to phaseRows grid items and break-all to unbroken JSON signal outputs', () => {
    render(<UmesHandlersPage />)

    for (const phaseId of ['a', 'b', 'c', 'd']) {
      const statusCell = screen.getByTestId(`phase-ad-status-${phaseId}`)
      const row = statusCell.parentElement
      expect(row).not.toBeNull()
      expect(row).toHaveClass('min-w-0')

      const children = Array.from(row!.children)
      expect(children).toHaveLength(3)
      for (const child of children) {
        expect(child).toHaveClass('min-w-0')
      }

      const signalCell = children[2]
      expect(signalCell.textContent).toContain('signal=')
      expect(signalCell).toHaveClass('break-all')
    }
  })

  it('contains long unbroken JSON outputs in phase A-D probe sections', () => {
    render(<UmesHandlersPage />)

    for (const testId of [
      'phase-c-submit-result',
      'phase-c-app-event-result',
      'phase-ab-sidebar-items',
      'phase-ab-profile-items',
      'phase-d-result',
    ]) {
      const node = screen.getByTestId(testId)
      expect(node).toHaveClass('min-w-0')
      expect(node).toHaveClass('break-all')
    }

    expect(screen.getByTestId('phase-ab-sidebar-items').parentElement).toHaveClass('min-w-0')
    expect(screen.getByTestId('phase-ab-profile-items').parentElement).toHaveClass('min-w-0')
  })
})
