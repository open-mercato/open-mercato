/// <reference path="../../types/css.d.ts" />
"use client"

import * as React from 'react'
import {
  MDXEditor,
  type MDXEditorMethods,
<<<<<<< HEAD
=======
  type Translation,
  markdownProcessingError$,
  translation$,
>>>>>>> 5fe898cfe2 (fix(ui,search,catalog,customers): resolve five reported UI and widget recovery issues (#12392, #12049, #10440, #11089, #11112) (#13256))
  headingsPlugin,
  listsPlugin,
  quotePlugin,
  thematicBreakPlugin,
  linkPlugin,
  linkDialogPlugin,
  imagePlugin,
  tablePlugin,
  markdownShortcutPlugin,
  diffSourcePlugin,
  toolbarPlugin,
  UndoRedo,
  BoldItalicUnderlineToggles,
  CodeToggle,
  StrikeThroughSupSubToggles,
  ListsToggle,
  BlockTypeSelect,
  CreateLink,
  InsertImage,
  InsertTable,
  InsertThematicBreak,
  Separator,
  DiffSourceToggleWrapper,
} from '@mdxeditor/editor'
import '@mdxeditor/editor/style.css'
<<<<<<< HEAD
=======
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
>>>>>>> 5fe898cfe2 (fix(ui,search,catalog,customers): resolve five reported UI and widget recovery issues (#12392, #12049, #10440, #11089, #11112) (#13256))
import { cn } from '@open-mercato/shared/lib/utils'
import { useTheme } from '../../theme'

type MdxEditorImplProps = {
  value?: string
  onChange: (markdown: string) => void
}

<<<<<<< HEAD
// WYSIWYG Markdown editor (MDXEditor / Lexical) wired to the CrudForm value/onChange
// contract. Markdown is the source of truth. Edits are buffered locally and committed
// on blur to avoid re-rendering the whole form on every keystroke.
export default function MdxEditorImpl({ value = '', onChange }: MdxEditorImplProps) {
  const editorRef = React.useRef<MDXEditorMethods>(null)
=======
type TranslateFn = (key: string, fallback?: string, params?: Record<string, string | number>) => string

export function buildCodeMirrorPhrases(t: TranslateFn): Record<string, string> {
  return {
    Accept: t('ui.forms.markdown.codemirror.accept', 'Accept'),
    all: t('ui.forms.markdown.codemirror.all', 'all'),
    'by word': t('ui.forms.markdown.codemirror.byWord', 'by word'),
    close: t('ui.forms.markdown.codemirror.close', 'close'),
    Completions: t('ui.forms.markdown.codemirror.completions', 'Completions'),
    'Control character': t('ui.forms.markdown.codemirror.controlCharacter', 'Control character'),
    'current match': t('ui.forms.markdown.codemirror.currentMatch', 'current match'),
    Diagnostics: t('ui.forms.markdown.codemirror.diagnostics', 'Diagnostics'),
    Find: t('ui.forms.markdown.codemirror.find', 'Find'),
    'Fold line': t('ui.forms.markdown.codemirror.foldLine', 'Fold line'),
    'folded code': t('ui.forms.markdown.codemirror.foldedCode', 'folded code'),
    'Folded lines': t('ui.forms.markdown.codemirror.foldedLines', 'Folded lines'),
    go: t('ui.forms.markdown.codemirror.go', 'go'),
    'Go to line': t('ui.forms.markdown.codemirror.goToLine', 'Go to line'),
    'match case': t('ui.forms.markdown.codemirror.matchCase', 'match case'),
    next: t('ui.forms.markdown.codemirror.next', 'next'),
    'No diagnostics': t('ui.forms.markdown.codemirror.noDiagnostics', 'No diagnostics'),
    'on line': t('ui.forms.markdown.codemirror.onLine', 'on line'),
    previous: t('ui.forms.markdown.codemirror.previous', 'previous'),
    regexp: t('ui.forms.markdown.codemirror.regexp', 'regexp'),
    Reject: t('ui.forms.markdown.codemirror.reject', 'Reject'),
    Replace: t('ui.forms.markdown.codemirror.replace', 'Replace'),
    replace: t('ui.forms.markdown.codemirror.replaceAction', 'replace'),
    'replace all': t('ui.forms.markdown.codemirror.replaceAll', 'replace all'),
    'replaced match on line $': t('ui.forms.markdown.codemirror.replacedMatchOnLine', 'replaced match on line $'),
    'replaced $ matches': t('ui.forms.markdown.codemirror.replacedMatches', 'replaced $ matches'),
    'Revert this chunk': t('ui.forms.markdown.codemirror.revertThisChunk', 'Revert this chunk'),
    'Selection deleted': t('ui.forms.markdown.codemirror.selectionDeleted', 'Selection deleted'),
    to: t('ui.forms.markdown.codemirror.to', 'to'),
    '$ unchanged lines': t('ui.forms.markdown.codemirror.unchangedLines', '$ unchanged lines'),
    unfold: t('ui.forms.markdown.codemirror.unfold', 'unfold'),
    'Unfold line': t('ui.forms.markdown.codemirror.unfoldLine', 'Unfold line'),
    'Unfolded lines': t('ui.forms.markdown.codemirror.unfoldedLines', 'Unfolded lines'),
  }
}

export default function MdxEditorImpl({ id, ariaLabelledBy, value = '', onChange, readOnly, codeBlockLanguages }: MarkdownFieldProps) {
  const editorRef = React.useRef<MDXEditorMethods>(null)
  const [container, setContainer] = React.useState<HTMLDivElement | null>(null)
  const [parseError, setParseError] = React.useState<string | null>(null)
>>>>>>> 5fe898cfe2 (fix(ui,search,catalog,customers): resolve five reported UI and widget recovery issues (#12392, #12049, #10440, #11089, #11112) (#13256))
  const latestRef = React.useRef<string>(value)
  const typingRef = React.useRef(false)
  const { resolvedTheme } = useTheme()
<<<<<<< HEAD
=======
  const t = useT()
  const translateEditor = React.useCallback<Translation>(
    (key, fallback, params) => t(`ui.forms.markdown.${key}`, fallback, params),
    [t],
  )
  const nonce = useContentSecurityPolicyNonce()
  const nextCodeMirrorPhrases = buildCodeMirrorPhrases(t)
  const phrasesSignature = Object.values(nextCodeMirrorPhrases).join('\0')
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on serialized values to keep extension identity stable when `t` reference changes without changing translations
  const codeMirrorPhrases = React.useMemo(() => nextCodeMirrorPhrases, [phrasesSignature])
  const codeMirrorExtensions = React.useMemo(
    () => [
      ...(nonce ? [EditorView.cspNonce.of(nonce)] : []),
      EditorState.phrases.of(codeMirrorPhrases),
    ],
    [codeMirrorPhrases, nonce],
  )
  const handleParseErrorChange = React.useCallback((next: { error: string; source: string } | null) => {
    setParseError(next?.error ?? null)
  }, [])
  const subscribedRealmRef = React.useRef<unknown>(null)
  const parseErrorUnsubscribeRef = React.useRef<(() => void) | null>(null)

  React.useEffect(() => {
    return () => {
      parseErrorUnsubscribeRef.current?.()
      parseErrorUnsubscribeRef.current = null
      subscribedRealmRef.current = null
    }
  }, [])
>>>>>>> 5fe898cfe2 (fix(ui,search,catalog,customers): resolve five reported UI and widget recovery issues (#12392, #12049, #10440, #11089, #11112) (#13256))

  // External value changes (form reset / async initial load) are pushed into the editor,
  // but never while the user is actively typing (would reset the caret).
  React.useEffect(() => {
    if (typingRef.current) return
    if (value !== latestRef.current) {
      latestRef.current = value
      editorRef.current?.setMarkdown(value ?? '')
    }
  }, [value])

  const commit = React.useCallback(() => {
    if (!typingRef.current) return
    typingRef.current = false
    onChange(latestRef.current)
  }, [onChange])

  const trimmedParseError = parseError?.trim() || null

  return (
<<<<<<< HEAD
    <div className="w-full overflow-hidden rounded-md border border-input bg-background" onBlur={commit}>
      <MDXEditor
=======
    <div
      ref={setContainer}
      data-testid="mdx-editor-container"
      className="w-full overflow-hidden rounded-md border border-input bg-background"
    >
      {trimmedParseError ? (
        <div
          role="alert"
          data-testid="mdx-parse-error-banner"
          className="border-b border-status-error-border bg-status-error-bg px-3 py-2 text-xs text-status-error-text space-y-1"
        >
          <p>{trimmedParseError.endsWith('.') ? trimmedParseError : `${trimmedParseError}.`}</p>
          <p>
            {t(
              'ui.forms.markdown.parseError.recovery',
              'You can fix the errors in source mode and switch to rich text mode when you are ready.',
            )}
          </p>
        </div>
      ) : null}
      {container && <MDXEditor
>>>>>>> 5fe898cfe2 (fix(ui,search,catalog,customers): resolve five reported UI and widget recovery issues (#12392, #12049, #10440, #11089, #11112) (#13256))
        ref={editorRef}
        markdown={value ?? ''}
        onChange={(markdown) => {
          typingRef.current = true
          latestRef.current = markdown
        }}
<<<<<<< HEAD
        className={cn('om-mdx-editor', resolvedTheme === 'dark' && 'dark-theme')}
        contentEditableClassName="om-mdx-prose"
        plugins={[
=======
        className={cn(
          'om-mdx-editor [&.mdxeditor-popup-container]:z-popover! [&_[class*=codeMirrorToolbar]]:static! [&_[class*=codeMirrorToolbar]]:flex-wrap [&_[class*=codeMirrorToolbar]]:justify-end [&_[class*=markdownParseError]]:hidden!',
          resolvedTheme === 'dark' && 'dark-theme',
        )}
        contentEditableClassName="om-mdx-prose"
        plugins={[
          {
            update: (realm) => {
              realm.pub(translation$, translateEditor)
              if (
                markdownProcessingError$
                && typeof realm?.sub === 'function'
                && subscribedRealmRef.current !== realm
              ) {
                parseErrorUnsubscribeRef.current?.()
                subscribedRealmRef.current = realm
                parseErrorUnsubscribeRef.current = realm.sub(markdownProcessingError$, handleParseErrorChange)
                if (typeof realm.getValue === 'function') {
                  handleParseErrorChange(realm.getValue(markdownProcessingError$))
                }
              }
            },
          },
>>>>>>> 5fe898cfe2 (fix(ui,search,catalog,customers): resolve five reported UI and widget recovery issues (#12392, #12049, #10440, #11089, #11112) (#13256))
          headingsPlugin(),
          listsPlugin(),
          quotePlugin(),
          thematicBreakPlugin(),
          linkPlugin(),
          linkDialogPlugin(),
          imagePlugin(),
          tablePlugin(),
          markdownShortcutPlugin(),
          diffSourcePlugin({ viewMode: 'rich-text' }),
          toolbarPlugin({
            toolbarContents: () => (
              <DiffSourceToggleWrapper>
                <UndoRedo />
                <Separator />
                <BoldItalicUnderlineToggles />
                <CodeToggle />
                <StrikeThroughSupSubToggles />
                <Separator />
                <ListsToggle />
                <Separator />
                <BlockTypeSelect />
                <Separator />
                <CreateLink />
                <InsertImage />
                <Separator />
                <InsertTable />
                <InsertThematicBreak />
              </DiffSourceToggleWrapper>
            ),
          }),
        ]}
      />
    </div>
  )
}
