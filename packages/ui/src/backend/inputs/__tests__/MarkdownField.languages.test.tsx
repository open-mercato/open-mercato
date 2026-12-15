import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import type { RealmPlugin, Translation } from '@mdxeditor/editor'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import type { ComponentOverride } from '@open-mercato/shared/modules/widgets/component-registry'
import polishDictionary from '../../../../../../apps/mercato/src/i18n/pl.json'
import { ComponentOverrideProvider } from '../../injection/ComponentOverrideProvider'
import MarkdownField, { MARKDOWN_FIELD_COMPONENT_HANDLE, type MarkdownFieldProps } from '../MarkdownField'
import MdxEditorImpl from '../MdxEditorImpl'

type Plugin = RealmPlugin & { name?: string; params?: { codeBlockLanguages?: Record<string, string> } }
type EditorRealm = Parameters<NonNullable<RealmPlugin['update']>>[0]
let mockPlugins: Plugin[] = []
let mockToolbarTranslation: Translation | undefined
const mockSetMarkdown = jest.fn()
const mockMount = jest.fn()
const mockUnmount = jest.fn()
jest.mock('@mdxeditor/editor/style.css', () => ({}), { virtual: true })
jest.mock('../../../theme', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }))
jest.mock('@mdxeditor/editor', () => {
  const ReactModule = require('react') as typeof React
  const Noop = () => null
  const translationCell = Symbol('editor translation')
  return {
    translation$: translationCell,
    ...Object.fromEntries([
      'headingsPlugin', 'listsPlugin', 'quotePlugin', 'thematicBreakPlugin', 'linkPlugin',
      'linkDialogPlugin', 'imagePlugin', 'tablePlugin', 'codeBlockPlugin', 'codeMirrorPlugin',
      'markdownShortcutPlugin', 'diffSourcePlugin', 'toolbarPlugin',
    ].map((name) => [name, (params?: Plugin['params']) => ({ name, params })])),
    ...Object.fromEntries([
      'UndoRedo', 'BoldItalicUnderlineToggles', 'CodeToggle', 'StrikeThroughSupSubToggles',
      'ListsToggle', 'BlockTypeSelect', 'CreateLink', 'InsertImage', 'InsertTable',
      'InsertThematicBreak', 'Separator', 'DiffSourceToggleWrapper',
    ].map((name) => [name, Noop])),
    MDXEditor: ReactModule.forwardRef(function Editor(props: {
      plugins: Plugin[]; markdown: string; onChange: (value: string) => void; translation?: Translation
    }, ref) {
      mockPlugins = props.plugins
      const initialTranslation = ReactModule.useRef(props.translation)
      ReactModule.useImperativeHandle(ref, () => ({ setMarkdown: mockSetMarkdown }))
      ReactModule.useEffect(() => {
        mockMount(initialTranslation.current?.('toolbar.bold', 'Bold'))
        mockToolbarTranslation = initialTranslation.current
        return () => { mockUnmount() }
      }, [])
      ReactModule.useEffect(() => {
        const realm = {
          pub: (cell: symbol, translation: Translation) => {
            if (cell === translationCell) mockToolbarTranslation = translation
          },
        } as unknown as EditorRealm
        for (const plugin of props.plugins) plugin.update?.(realm)
      })
      return ReactModule.createElement('textarea', {
        'aria-label': 'Markdown', defaultValue: props.markdown,
        onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => props.onChange(event.target.value),
      })
    }),
  }
})

const liveEditor: ComponentOverride<MarkdownFieldProps> = {
  target: { componentId: MARKDOWN_FIELD_COMPONENT_HANDLE }, priority: 0,
  wrapper: () => MdxEditorImpl,
}

const dictionaries = {
  en: {},
  pl: { ...polishDictionary, 'custom.languages.script': 'Skrypt' },
}

function options() {
  return mockPlugins.find((plugin) => plugin.name === 'codeMirrorPlugin')?.params?.codeBlockLanguages
}

function EditorHost({ overrides, locale = 'en' }: {
  overrides: ComponentOverride<MarkdownFieldProps>[]
  locale?: 'en' | 'pl'
}) {
  const [value, setValue] = React.useState('```js\noriginal\n```')
  return (
    <I18nProvider locale={locale} dict={dictionaries[locale]}>
      <ComponentOverrideProvider overrides={[liveEditor, ...overrides] as ComponentOverride[]}>
        <MarkdownField value={value} onChange={setValue} codeBlockLanguages={{ php: 'PHP' }} />
      </ComponentOverrideProvider>
    </I18nProvider>
  )
}

beforeEach(() => {
  mockToolbarTranslation = undefined
  mockPlugins = []
  jest.clearAllMocks()
})

it('applies module-style props transforms through the real host and composes a direct patch', () => {
  const overrides: ComponentOverride<MarkdownFieldProps>[] = [{
    target: { componentId: MARKDOWN_FIELD_COMPONENT_HANDLE }, priority: 10,
    propsTransform: (props) => ({ ...props, codeBlockLanguages: {
      ...props.codeBlockLanguages, rust: 'Rust', js: 'ECMAScript', sql: null,
    } }),
  }]
  const { container } = render(<EditorHost overrides={overrides} />)
  expect(container.querySelector('[data-component-handle="section:ui.inputs.MarkdownField"]')).toBeTruthy()
  expect(options()).toMatchObject({ '': 'Plain text', php: 'PHP', rust: 'Rust', js: 'ECMAScript' })
  expect(options()).not.toHaveProperty('sql')
})

it('updates late overrides and translated labels without remounting or resetting unsaved content', () => {
  const view = render(<EditorHost overrides={[]} />)
  const input = screen.getByRole('textbox', { name: 'Markdown' })
  fireEvent.change(input, { target: { value: '```rust\nunsaved work\n```' } })
  const overrides: ComponentOverride<MarkdownFieldProps>[] = [{
    target: { componentId: MARKDOWN_FIELD_COMPONENT_HANDLE }, priority: 10,
    propsTransform: (props) => ({ ...props, codeBlockLanguages: {
      ...props.codeBlockLanguages, js: { label: 'Script', labelKey: 'custom.languages.script' },
    } }),
  }]
  view.rerender(<EditorHost overrides={overrides} />)
  expect(options()?.js).toBe('Script')
  view.rerender(<EditorHost overrides={overrides} locale="pl" />)
  expect(options()?.js).toBe('Skrypt')
  expect(screen.getByRole('textbox', { name: 'Markdown' })).toBe(input)
  expect(input).toHaveValue('```rust\nunsaved work\n```')
  expect(mockMount).toHaveBeenCalledTimes(1)
  expect(mockUnmount).not.toHaveBeenCalled()
  expect(mockSetMarkdown).not.toHaveBeenCalled()
})

it('localizes toolbar and editor labels and follows the app locale without remounting', () => {
  const view = render(<EditorHost overrides={[]} locale="pl" />)
  const input = screen.getByRole('textbox', { name: 'Markdown' })
  fireEvent.change(input, { target: { value: 'unsaved work' } })

  expect(mockMount).toHaveBeenCalledWith('Pogrubienie')
  expect(mockToolbarTranslation?.('toolbar.bold', 'Bold')).toBe('Pogrubienie')
  expect(mockToolbarTranslation?.('toolbar.blockTypes.heading', 'Heading {{level}}', { level: 2 })).toBe('Nagłówek 2')
  expect(mockToolbarTranslation?.('toolbar.undo', 'Undo {{shortcut}}', { shortcut: 'Ctrl+Z' })).toBe('Cofnij Ctrl+Z')
  expect(mockToolbarTranslation?.('dialogControls.save', 'Save')).toBe('Zapisz')
  expect(mockToolbarTranslation?.('table.deleteTable', 'Delete table')).toBe('Usuń tabelę')
  expect(mockToolbarTranslation?.('codeblock.delete', 'Delete code block')).toBe('Usuń blok kodu')
  expect(mockToolbarTranslation?.('linkPreview.open', 'Open {{url}} in new window', { url: 'https://example.com' }))
    .toBe('Otwórz https://example.com w nowym oknie')

  view.rerender(<EditorHost overrides={[]} locale="en" />)
  expect(mockToolbarTranslation?.('toolbar.bold', 'Bold')).toBe('Bold')
  expect(mockToolbarTranslation?.('toolbar.blockTypes.heading', 'Heading {{level}}', { level: 2 })).toBe('Heading 2')
  expect(screen.getByRole('textbox', { name: 'Markdown' })).toBe(input)
  expect(input).toHaveValue('unsaved work')
  expect(mockMount).toHaveBeenCalledTimes(1)
  expect(mockUnmount).not.toHaveBeenCalled()
})
