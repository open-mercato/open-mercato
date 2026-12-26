/**
 * @jest-environment jsdom
 *
 * The global search also binds Cmd+K on window. The editor's palette has to
 * handle the key before any such listener and claim it (preventDefault), so the
 * search can leave it alone and one press opens only the palette.
 */
import * as React from 'react'
import { act, fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => ({ get: () => null, toString: () => '' }),
  usePathname: () => '/backend/workflows/definitions/visual-editor',
}))

const apiCallMock = jest.fn(async () => ({ data: { id: 'wf-1' } }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => {
  const actual = jest.requireActual('@open-mercato/ui/backend/utils/apiCall')
  return {
    ...actual,
    apiCall: (...args: unknown[]) => apiCallMock(...(args as [])),
  }
})

jest.mock('@open-mercato/ui/backend/inputs/EventSelect', () => ({
  useAvailableEvents: () => ({ events: [], isLoading: false }),
  EventSelect: () => null,
}))

jest.mock('../../../../components/DefinitionTriggersEditor', () => ({
  DefinitionTriggersEditor: () => null,
}))
jest.mock('../../../../components/ContextSchemaEditor', () => ({
  ContextSchemaEditor: () => null,
}))
jest.mock('../../../../components/DefinitionErrorHandlerField', () => ({
  DefinitionErrorHandlerField: () => null,
}))
jest.mock('../../../../components/TemplateGalleryDialog', () => ({
  TemplateGalleryDialog: () => null,
}))

type StubNode = { id: string; data: { label?: string } }
jest.mock('../../../../components/WorkflowGraph', () => ({
  WorkflowGraph: ({
    initialNodes,
    onNodeClick,
  }: {
    initialNodes?: StubNode[]
    onNodeClick?: (event: unknown, node: StubNode) => void
  }) => (
    <ul data-testid="canvas">
      {(initialNodes ?? []).map((node) => (
        <li key={node.id}>
          <button type="button" data-testid="canvas-node" onClick={() => onNodeClick?.({}, node)}>
            {String(node.data?.label ?? '')}
          </button>
        </li>
      ))}
    </ul>
  ),
  WorkflowGraphReadOnly: () => null,
}))

jest.mock('../../../../components/NodeEditDialogCrudForm', () => ({
  NodeEditDialogCrudForm: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="node-dialog" /> : null,
}))
jest.mock('../../../../components/NodeEditDialog', () => ({ NodeEditDialog: () => null }))
jest.mock('../../../../components/EdgeEditDialogCrudForm', () => ({ EdgeEditDialogCrudForm: () => null }))
jest.mock('../../../../components/EdgeEditDialog', () => ({ EdgeEditDialog: () => null }))

import VisualEditorPage from '../page'

function stubMatchMedia() {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }),
  })
}

describe('visual editor Cmd+K palette shortcut', () => {
  beforeEach(() => {
    stubMatchMedia()
    // jsdom has no scrollIntoView; the palette list calls it when it opens.
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => undefined
    window.localStorage.clear()
  })

  test('the palette claims Cmd+K before a window listener registered earlier', () => {
    // Stands in for the global search, which is mounted by the shell before the page.
    const seenByEarlierListener: boolean[] = []
    const earlierListener = (event: KeyboardEvent) => seenByEarlierListener.push(event.defaultPrevented)
    window.addEventListener('keydown', earlierListener)

    try {
      renderWithProviders(<VisualEditorPage />)
      act(() => {
        fireEvent.keyDown(window, { key: 'k', metaKey: true })
      })
    } finally {
      window.removeEventListener('keydown', earlierListener)
    }

    expect(seenByEarlierListener).toEqual([true])
    expect(screen.getByPlaceholderText('Search commands…')).toBeTruthy()
  })
})
