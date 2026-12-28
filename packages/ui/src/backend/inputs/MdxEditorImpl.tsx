/// <reference path="../../types/css.d.ts" />
"use client"

import * as React from 'react'
import {
  MDXEditor,
  type MDXEditorMethods,
  type MdastExtension,
  type Translation,
  addMdastExtension$,
  markdownProcessingError$,
  translation$,
  headingsPlugin,
  listsPlugin,
  quotePlugin,
  thematicBreakPlugin,
  linkPlugin,
  linkDialogPlugin,
  imagePlugin,
  tablePlugin,
  codeBlockPlugin,
  codeMirrorPlugin,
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
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { cn } from '@open-mercato/shared/lib/utils'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useTheme } from '../../theme'
import { useContentSecurityPolicyNonce } from '../../theme/ContentSecurityPolicyProvider'

import type { MarkdownFieldProps } from './MarkdownField'
import { resolveMarkdownCodeBlockLanguages } from '../markdown/codeBlockLanguages'

type TranslateFn = (key: string, fallback?: string, params?: Record<string, string | number>) => string

type MdastExtensionObject = Exclude<MdastExtension, ReadonlyArray<unknown>>
type MdastTransform = NonNullable<MdastExtensionObject['transforms']>[number]
type MdastRoot = Parameters<MdastTransform>[0]

type MdxJsxAttributeValueExpression = {
  type: 'mdxJsxAttributeValueExpression'
  value: string
}

type MdxJsxAttribute = {
  type: 'mdxJsxAttribute'
  name: string
  value?: string | MdxJsxAttributeValueExpression | null
}

type MdxJsxExpressionAttribute = {
  type: 'mdxJsxExpressionAttribute'
  value: string
}

type MdxJsxAnyAttribute = MdxJsxAttribute | MdxJsxExpressionAttribute

type MdastNodeLike = {
  type: string
  name?: string | null
  value?: string
  attributes?: MdxJsxAnyAttribute[]
  children?: MdastNodeLike[]
}

type AstContext = 'flow' | 'phrasing'

const INLINE_FORMATTING_TAGS = new Set(['u', 'code', 'sup', 'sub'])
const ALLOWED_HTML_FORMATTING_TOKENS = new Set([
  '<u>',
  '</u>',
  '<code>',
  '</code>',
  '<sup>',
  '</sup>',
  '<sub>',
  '</sub>',
])
const ALLOWED_IMAGE_ATTRIBUTES = new Set(['src', 'alt', 'title', 'width', 'height'])
const DIMENSION_ATTRIBUTE_PATTERN = /^\d+(?:\.\d+)?(?:px)?$/i
const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])
const BLOCK_NODE_TYPES = new Set([
  'paragraph',
  'heading',
  'blockquote',
  'list',
  'code',
  'table',
  'thematicBreak',
  'definition',
  'footnoteDefinition',
  'yaml',
  'toml',
])
const FLOW_CONTAINER_TYPES = new Set([
  'root',
  'blockquote',
  'listItem',
  'footnoteDefinition',
])

function isSafeImageSrc(rawSrc: string): boolean {
  const trimmed = rawSrc.trim()
  if (!trimmed) return false
  const normalized = trimmed.replace(/[\u0000-\u001f\u007f\s]+/g, '').toLowerCase()
  if (/^(javascript|vbscript|file):/.test(normalized)) return false
  if (
    normalized.startsWith('data:')
    && !/^data:image\/(png|jpe?g|gif|webp|avif|bmp|ico)[;,]/.test(normalized)
  ) {
    return false
  }
  return true
}

function filterSafeImageAttributes(attributes: MdxJsxAnyAttribute[] | undefined): MdxJsxAttribute[] | null {
  if (!attributes) return null
  const filtered: MdxJsxAttribute[] = []
  let hasValidSrc = false

  for (const attr of attributes) {
    if (attr.type !== 'mdxJsxAttribute' || typeof attr.value !== 'string') continue
    if (!ALLOWED_IMAGE_ATTRIBUTES.has(attr.name)) continue
    if (attr.name === 'src') {
      if (!isSafeImageSrc(attr.value)) return null
      hasValidSrc = true
      filtered.push({ type: 'mdxJsxAttribute', name: 'src', value: attr.value })
      continue
    }
    if (attr.name === 'width' || attr.name === 'height') {
      const trimmed = attr.value.trim()
      if (!DIMENSION_ATTRIBUTE_PATTERN.test(trimmed)) continue
      filtered.push({ type: 'mdxJsxAttribute', name: attr.name, value: trimmed })
      continue
    }
    filtered.push({ type: 'mdxJsxAttribute', name: attr.name, value: attr.value })
  }

  return hasValidSrc ? filtered : null
}

function formatJsxAttribute(attr: MdxJsxAnyAttribute): string {
  if (attr.type === 'mdxJsxExpressionAttribute') {
    return `{${attr.value}}`
  }
  if (attr.value === null || attr.value === undefined) {
    return attr.name
  }
  if (typeof attr.value === 'string') {
    if (attr.value.includes('"') && !attr.value.includes("'")) {
      return `${attr.name}='${attr.value}'`
    }
    return `${attr.name}="${attr.value.replace(/"/g, '&quot;')}"`
  }
  return `${attr.name}={${attr.value.value}}`
}

function formatAttributesSuffix(attributes: MdxJsxAnyAttribute[] | undefined): string {
  if (!attributes || attributes.length === 0) return ''
  return ` ${attributes.map(formatJsxAttribute).join(' ')}`
}

function formatOpeningTag(tagName: string | null | undefined, attributes: MdxJsxAnyAttribute[] | undefined): string {
  if (!tagName) return '<>'
  return `<${tagName}${formatAttributesSuffix(attributes)}>`
}

function formatClosingTag(tagName: string | null | undefined): string {
  if (!tagName) return '</>'
  return `</${tagName}>`
}

function formatEmptyTag(tagName: string | null | undefined, attributes: MdxJsxAnyAttribute[] | undefined): string {
  if (!tagName) return '<></>'
  const suffix = formatAttributesSuffix(attributes)
  if (VOID_HTML_TAGS.has(tagName.toLowerCase())) {
    return `<${tagName}${suffix} />`
  }
  return `<${tagName}${suffix}></${tagName}>`
}

function mergeAdjacentTextNodes(nodes: MdastNodeLike[]): MdastNodeLike[] {
  const merged: MdastNodeLike[] = []
  for (const node of nodes) {
    const previous = merged[merged.length - 1]
    if (
      previous
      && previous.type === 'text'
      && node.type === 'text'
      && typeof previous.value === 'string'
      && typeof node.value === 'string'
    ) {
      previous.value += node.value
    } else {
      merged.push(node)
    }
  }
  return merged
}

function wrapPhrasingRunsInParagraphs(nodes: MdastNodeLike[]): MdastNodeLike[] {
  const result: MdastNodeLike[] = []
  let phrasingBuffer: MdastNodeLike[] = []

  const flushPhrasing = () => {
    if (phrasingBuffer.length === 0) return
    result.push({
      type: 'paragraph',
      children: mergeAdjacentTextNodes(phrasingBuffer),
    })
    phrasingBuffer = []
  }

  for (const node of nodes) {
    if (BLOCK_NODE_TYPES.has(node.type)) {
      flushPhrasing()
      result.push(node)
    } else {
      phrasingBuffer.push(node)
    }
  }
  flushPhrasing()
  return result
}

function transformNode(node: MdastNodeLike, context: AstContext): MdastNodeLike[] {
  if (node.type === 'html') {
    const rawHtml = typeof node.value === 'string' ? node.value : ''
    if (context === 'phrasing' && ALLOWED_HTML_FORMATTING_TOKENS.has(rawHtml)) {
      return [node]
    }
    const textNode: MdastNodeLike = { type: 'text', value: rawHtml }
    return context === 'flow' ? [{ type: 'paragraph', children: [textNode] }] : [textNode]
  }

  if (node.type === 'mdxJsxTextElement' || node.type === 'mdxJsxFlowElement') {
    const rawChildren = Array.isArray(node.children) ? node.children : []

    if (
      context === 'phrasing'
      && node.type === 'mdxJsxTextElement'
      && typeof node.name === 'string'
      && INLINE_FORMATTING_TAGS.has(node.name)
    ) {
      return [{
        ...node,
        attributes: [],
        children: transformChildren(rawChildren, 'phrasing'),
      }]
    }

    if (node.name === 'img' && rawChildren.length === 0) {
      const safeAttributes = filterSafeImageAttributes(node.attributes)
      if (safeAttributes) {
        return [{
          ...node,
          attributes: safeAttributes,
          children: [],
        }]
      }
    }

    if (rawChildren.length === 0) {
      const emptyText: MdastNodeLike = {
        type: 'text',
        value: formatEmptyTag(node.name, node.attributes),
      }
      return context === 'flow' ? [{ type: 'paragraph', children: [emptyText] }] : [emptyText]
    }

    const childContext: AstContext = node.type === 'mdxJsxFlowElement' && context === 'flow' ? 'flow' : 'phrasing'
    const transformedChildren = transformChildren(rawChildren, childContext)
    const openingText: MdastNodeLike = {
      type: 'text',
      value: formatOpeningTag(node.name, node.attributes),
    }
    const closingText: MdastNodeLike = {
      type: 'text',
      value: formatClosingTag(node.name),
    }

    if (context === 'flow') {
      return wrapPhrasingRunsInParagraphs([openingText, ...transformedChildren, closingText])
    }
    return [openingText, ...transformedChildren, closingText]
  }

  if (Array.isArray(node.children)) {
    const childContext: AstContext =
      FLOW_CONTAINER_TYPES.has(node.type) || node.type === 'list'
        ? 'flow'
        : 'phrasing'
    return [{
      ...node,
      children: transformChildren(node.children, childContext),
    }]
  }

  return [node]
}

function transformChildren(children: MdastNodeLike[], context: AstContext): MdastNodeLike[] {
  const nextChildren: MdastNodeLike[] = []
  for (const child of children) {
    nextChildren.push(...transformNode(child, context))
  }
  return context === 'phrasing' ? mergeAdjacentTextNodes(nextChildren) : nextChildren
}

export function showHtmlAsText(tree: MdastRoot): MdastRoot {
  const root = tree as unknown as MdastNodeLike
  if (!Array.isArray(root.children)) {
    return tree
  }
  root.children = transformChildren(root.children, 'flow')
  return tree
}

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
  const latestRef = React.useRef<string>(value)
  const { resolvedTheme } = useTheme()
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

  React.useEffect(() => {
    if (value !== latestRef.current) {
      latestRef.current = value
      editorRef.current?.setMarkdown(value ?? '')
    }
  }, [value])

  React.useEffect(() => {
    if (!ariaLabelledBy || !container) return

    const applyLabelAttributes = () => {
      const contentEditable = container.querySelector<HTMLElement>('.om-mdx-prose[contenteditable]')
      if (!contentEditable) return
      if (id && contentEditable.getAttribute('id') !== id) {
        contentEditable.setAttribute('id', id)
      }
      if (contentEditable.getAttribute('aria-labelledby') !== ariaLabelledBy) {
        contentEditable.setAttribute('aria-labelledby', ariaLabelledBy)
      }
    }

    applyLabelAttributes()
    const observer = new MutationObserver(applyLabelAttributes)
    observer.observe(container, { childList: true, subtree: true })

    return () => {
      observer.disconnect()
      const contentEditable = container.querySelector<HTMLElement>('.om-mdx-prose[contenteditable]')
      if (!contentEditable) return
      if (id && contentEditable.getAttribute('id') === id) {
        contentEditable.removeAttribute('id')
      }
      if (contentEditable.getAttribute('aria-labelledby') === ariaLabelledBy) {
        contentEditable.removeAttribute('aria-labelledby')
      }
    }
  }, [ariaLabelledBy, container, id])

  const trimmedParseError = parseError?.trim() || null

  return (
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
        ref={editorRef}
        overlayContainer={container.closest<HTMLElement>('[role="dialog"]') ?? undefined}
        markdown={value ?? ''}
        translation={translateEditor}
        readOnly={readOnly}
        onChange={(markdown, initialMarkdownNormalize) => {
          if (readOnly || initialMarkdownNormalize || markdown === latestRef.current) return
          latestRef.current = markdown
          onChange(markdown)
        }}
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
          headingsPlugin(),
          listsPlugin(),
          quotePlugin(),
          thematicBreakPlugin(),
          linkPlugin(),
          linkDialogPlugin(),
          imagePlugin(),
          tablePlugin(),
          codeBlockPlugin({ defaultCodeBlockLanguage: '' }),
          codeMirrorPlugin({
            codeMirrorExtensions,
            codeBlockLanguages: resolveMarkdownCodeBlockLanguages(t, codeBlockLanguages),
          }),
          markdownShortcutPlugin(),
          diffSourcePlugin({ viewMode: 'rich-text', codeMirrorExtensions }),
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
          {
            init: (realm) => {
              if (addMdastExtension$ && typeof realm?.pub === 'function') {
                realm.pub(addMdastExtension$, { transforms: [showHtmlAsText] })
              }
            },
          },
        ]}
      />}
    </div>
  )
}
