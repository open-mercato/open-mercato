/** @jest-environment jsdom */

import * as React from 'react'
import { render, screen } from '@testing-library/react'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, params?: Record<string, unknown>) => (params ? `${key} ${JSON.stringify(params)}` : key),
}))

import { EditorStatusPresence } from '../backend/documents/[id]/EditorStatusPresence'
import { wideWorkspaceStyle } from '../backend/documents/[id]/workspaceLayout'

describe('wide document workspace', () => {
  it('spans the backend content column through the AppShell offset', () => {
    const style = wideWorkspaceStyle()
    expect(String(style.width)).toContain('var(--app-content-offset, 0px)')
    expect(String(style.marginLeft)).toContain('1536px')
    expect(style.marginLeft).toEqual(style.marginRight)
  })

  it('folds the realtime notice into the status pill', () => {
    render(
      <EditorStatusPresence
        status="offline"
        users={[]}
        counts={{ words: 1, characters: 4 }}
        mode="edit"
        canEdit={false}
        onModeChange={jest.fn()}
        statusNotice="documents.editor.realtime.singleUserFallback"
      />,
    )
    const pill = screen.getByTestId('documents-editor-status-pill')
    expect(pill.textContent).toContain('documents.editor.realtime.offline')
    expect(pill.textContent).toContain('documents.editor.realtime.singleUserFallback')
  })
})

