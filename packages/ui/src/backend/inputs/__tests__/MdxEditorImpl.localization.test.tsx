/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, render, screen } from '@testing-library/react'
import { EditorState } from '@codemirror/state'

const mockCodeMirrorPlugin = jest.fn()
const mockDiffSourcePlugin = jest.fn()
const mockUnsubscribe = jest.fn()

type MockPlugin = {
  init?: (realm: {
    sub: (cell: unknown, cb: (value: { error: string; source: string } | null) => void) => () => void
    getValue: (cell: unknown) => { error: string; source: string } | null
  }) => void
  update?: (realm: { pub: (cell: unknown, value: unknown) => void }) => void
}

let capturedParseErrorListener: ((value: { error: string; source: string } | null) => void) | null = null
let mockInitialParseError: { error: string; source: string } | null = null

const polishDictionary: Record<string, string> = {
  'ui.forms.markdown.codemirror.accept': 'Akceptuj',
  'ui.forms.markdown.codemirror.all': 'wszystkie',
  'ui.forms.markdown.codemirror.byWord': 'całe wyrazy',
  'ui.forms.markdown.codemirror.close': 'zamknij',
  'ui.forms.markdown.codemirror.completions': 'Podpowiedzi',
  'ui.forms.markdown.codemirror.controlCharacter': 'Znak sterujący',
  'ui.forms.markdown.codemirror.currentMatch': 'bieżące dopasowanie',
  'ui.forms.markdown.codemirror.diagnostics': 'Diagnostyka',
  'ui.forms.markdown.codemirror.find': 'Znajdź',
  'ui.forms.markdown.codemirror.foldLine': 'Zwiń wiersz',
  'ui.forms.markdown.codemirror.foldedCode': 'zwinięty kod',
  'ui.forms.markdown.codemirror.foldedLines': 'Zwinięto wiersze',
  'ui.forms.markdown.codemirror.go': 'przejdź',
  'ui.forms.markdown.codemirror.goToLine': 'Przejdź do wiersza',
  'ui.forms.markdown.codemirror.matchCase': 'uwzględnij wielkość liter',
  'ui.forms.markdown.codemirror.next': 'następne',
  'ui.forms.markdown.codemirror.noDiagnostics': 'Brak diagnostyki',
  'ui.forms.markdown.codemirror.onLine': 'w wierszu',
  'ui.forms.markdown.codemirror.previous': 'poprzednie',
  'ui.forms.markdown.codemirror.regexp': 'wyrażenie regularne',
  'ui.forms.markdown.codemirror.reject': 'Odrzuć',
  'ui.forms.markdown.codemirror.replace': 'Zamień',
  'ui.forms.markdown.codemirror.replaceAction': 'zamień',
  'ui.forms.markdown.codemirror.replaceAll': 'zamień wszystkie',
  'ui.forms.markdown.codemirror.replacedMatchOnLine': 'zamieniono dopasowanie w wierszu $',
  'ui.forms.markdown.codemirror.replacedMatches': 'zamieniono $ dopasowań',
  'ui.forms.markdown.codemirror.revertThisChunk': 'Cofnij ten fragment',
  'ui.forms.markdown.codemirror.selectionDeleted': 'Usunięto zaznaczenie',
  'ui.forms.markdown.codemirror.to': 'do',
  'ui.forms.markdown.codemirror.unchangedLines': '$ niezmienionych wierszy',
  'ui.forms.markdown.codemirror.unfold': 'rozwiń',
  'ui.forms.markdown.codemirror.unfoldLine': 'Rozwiń wiersz',
  'ui.forms.markdown.codemirror.unfoldedLines': 'Rozwinięto wiersze',
  'ui.forms.markdown.parseError.recovery':
    'Możesz poprawić błędy w trybie źródłowym i wrócić do trybu tekstu sformatowanego, gdy wszystko będzie gotowe.',
}

jest.mock('@mdxeditor/editor/style.css', () => ({}), { virtual: true })
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => polishDictionary[key] ?? fallback ?? key,
}))
jest.mock('../../../theme', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}))
jest.mock('@mdxeditor/editor', () => {
  const ReactModule = require('react') as typeof React
  const noop = () => null
  const markdownProcessingErrorCell = { __mockCell: 'markdownProcessingError$' }
  const translationCell = { __mockCell: 'translation$' }
  return {
    ...Object.fromEntries([
      'headingsPlugin', 'listsPlugin', 'quotePlugin', 'thematicBreakPlugin',
      'linkPlugin', 'linkDialogPlugin', 'imagePlugin', 'tablePlugin', 'codeBlockPlugin',
      'markdownShortcutPlugin', 'toolbarPlugin',
      'UndoRedo', 'BoldItalicUnderlineToggles', 'CodeToggle',
      'StrikeThroughSupSubToggles', 'ListsToggle', 'BlockTypeSelect',
      'CreateLink', 'InsertImage', 'InsertTable', 'InsertThematicBreak',
      'Separator', 'DiffSourceToggleWrapper',
    ].map((name) => [name, noop])),
    codeMirrorPlugin: (...args: unknown[]) => mockCodeMirrorPlugin(...args),
    diffSourcePlugin: (...args: unknown[]) => mockDiffSourcePlugin(...args),
    markdownProcessingError$: markdownProcessingErrorCell,
    translation$: translationCell,
    MDXEditor: ReactModule.forwardRef(function MockEditor(
      props: { className?: string; plugins?: MockPlugin[] },
      ref,
    ) {
      const realmRef = ReactModule.useRef<{
        pub: jest.Mock
        sub: (cell: unknown, cb: (value: { error: string; source: string } | null) => void) => () => void
        getValue: (cell: unknown) => { error: string; source: string } | null
      } | null>(null)
      if (!realmRef.current) {
        realmRef.current = {
          pub: jest.fn(),
          sub: (cell, cb) => {
            if (cell === markdownProcessingErrorCell) {
              capturedParseErrorListener = cb
            }
            return mockUnsubscribe
          },
          getValue: (cell) => (cell === markdownProcessingErrorCell ? mockInitialParseError : null),
        }
        for (const plugin of props.plugins ?? []) {
          plugin?.init?.(realmRef.current)
        }
      }
      ReactModule.useEffect(() => {
        if (!realmRef.current) return
        for (const plugin of props.plugins ?? []) {
          plugin?.update?.(realmRef.current)
        }
      })
      ReactModule.useImperativeHandle(ref, () => ({ setMarkdown: jest.fn() }))
      return ReactModule.createElement('div', { className: props.className })
    }),
  }
})

import MdxEditorImpl, { buildCodeMirrorPhrases } from '../MdxEditorImpl'

describe('MdxEditorImpl localization (#12049)', () => {
  beforeEach(() => {
    mockCodeMirrorPlugin.mockReset()
    mockDiffSourcePlugin.mockReset()
    mockUnsubscribe.mockReset()
    capturedParseErrorListener = null
    mockInitialParseError = null
  })

  it('builds localized CodeMirror phrases and resolves placeholder templates via EditorState.phrase', () => {
    const t = (key: string, fallback?: string) => polishDictionary[key] ?? fallback ?? key
    const phrases = buildCodeMirrorPhrases(t)
    const state = EditorState.create({
      doc: 'hello world',
      extensions: [EditorState.phrases.of(phrases)],
    })

    expect(state.phrase('Find')).toBe('Znajdź')
    expect(state.phrase('Replace')).toBe('Zamień')
    expect(state.phrase('Go to line')).toBe('Przejdź do wiersza')
    expect(state.phrase('match case')).toBe('uwzględnij wielkość liter')
    expect(state.phrase('replaced $ matches', 3)).toBe('zamieniono 3 dopasowań')
    expect(state.phrase('replaced match on line $', 7)).toBe('zamieniono dopasowanie w wierszu 7')
    expect(state.phrase('$ unchanged lines', 5)).toBe('5 niezmienionych wierszy')
  })

  it('passes the CodeMirror phrases extension to both codeMirrorPlugin and diffSourcePlugin', () => {
    render(<MdxEditorImpl value="Hello" onChange={jest.fn()} />)

    expect(mockCodeMirrorPlugin).toHaveBeenCalled()
    expect(mockDiffSourcePlugin).toHaveBeenCalled()

    const codeMirrorArgs = mockCodeMirrorPlugin.mock.calls.at(-1)?.[0] as { codeMirrorExtensions: unknown[] }
    const diffSourceArgs = mockDiffSourcePlugin.mock.calls.at(-1)?.[0] as { codeMirrorExtensions: unknown[] }

    expect(codeMirrorArgs.codeMirrorExtensions.length).toBeGreaterThanOrEqual(1)
    expect(diffSourceArgs.codeMirrorExtensions).toEqual(codeMirrorArgs.codeMirrorExtensions)

    const state = EditorState.create({
      doc: 'sample',
      extensions: codeMirrorArgs.codeMirrorExtensions as Parameters<typeof EditorState.create>[0]['extensions'],
    })
    expect(state.phrase('Find')).toBe('Znajdź')
    expect(state.phrase('Replace')).toBe('Zamień')
    expect(state.phrase('next')).toBe('następne')
    expect(state.phrase('previous')).toBe('poprzednie')
  })

  it('renders a localized parse-error banner, hides the built-in English banner, and clears on recovery', () => {
    const { container, unmount } = render(<MdxEditorImpl value="Hello" onChange={jest.fn()} />)

    expect(screen.queryByTestId('mdx-parse-error-banner')).toBeNull()
    const editor = container.querySelector('.om-mdx-editor')
    expect(editor).toHaveClass('[&_[class*=markdownParseError]]:hidden!')

    act(() => {
      capturedParseErrorListener?.({
        error: 'Unexpected end of file in JSX',
        source: '<Broken',
      })
    })

    const banner = screen.getByTestId('mdx-parse-error-banner')
    expect(banner).toHaveAttribute('role', 'alert')
    expect(banner).toHaveTextContent('Unexpected end of file in JSX.')
    expect(banner).toHaveTextContent(polishDictionary['ui.forms.markdown.parseError.recovery'])

    act(() => {
      capturedParseErrorListener?.(null)
    })
    expect(screen.queryByTestId('mdx-parse-error-banner')).toBeNull()

    unmount()
    expect(mockUnsubscribe).toHaveBeenCalled()
  })

  it('syncs an initial parse error safely in commit-phase update without double trailing periods', () => {
    mockInitialParseError = {
      error: 'Unexpected end of file in JSX.',
      source: '<Broken',
    }
    render(<MdxEditorImpl value="<Broken" onChange={jest.fn()} />)

    const banner = screen.getByTestId('mdx-parse-error-banner')
    expect(banner).toHaveTextContent('Unexpected end of file in JSX.')
    expect(banner.textContent).not.toContain('JSX..')
    expect(banner).toHaveTextContent(polishDictionary['ui.forms.markdown.parseError.recovery'])
  })
})
