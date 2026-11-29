"use client"

import * as React from 'react'
import dynamic from 'next/dynamic'
import type { ComponentType } from 'react'
import { ComponentReplacementHandles } from '@open-mercato/shared/modules/widgets/component-registry'
import { useRegisteredComponent } from '../injection/useRegisteredComponent'
import type { MarkdownCodeBlockLanguages } from '../markdown/codeBlockLanguages'

export type MarkdownFieldProps = {
  id?: string
  ariaLabelledBy?: string
  value?: string
  onChange: (markdown: string) => void
  readOnly?: boolean
  codeBlockLanguages?: MarkdownCodeBlockLanguages
}

const isTestEnv =
  typeof process !== 'undefined' &&
  (process.env.NODE_ENV === 'test' || typeof process.env.JEST_WORKER_ID !== 'undefined')

// Lightweight stand-in for unit tests (jsdom): MDXEditor/Lexical pull in ESM + CSS that jest
// would have to transform, so under test we render a plain controlled textarea instead.
const MarkdownFieldTestStub: ComponentType<MarkdownFieldProps> = ({ id, ariaLabelledBy, value, onChange, readOnly }) => (
  <textarea
    id={id}
    aria-labelledby={ariaLabelledBy}
    data-testid="markdown-field"
    className="min-h-[160px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
    value={value ?? ''}
    readOnly={readOnly}
    onChange={(event) => onChange(event.target.value)}
  />
)

const MarkdownFieldLive = dynamic(() => import('./MdxEditorImpl'), { ssr: false }) as ComponentType<MarkdownFieldProps>

// Canonical Markdown editor for the whole app: a WYSIWYG MDXEditor (Lexical) that emits Markdown.
// Client-only (Lexical needs the DOM), loaded via next/dynamic with ssr disabled. Use this
// everywhere a Markdown editing field is needed.
const MarkdownFieldBase: ComponentType<MarkdownFieldProps> = isTestEnv ? MarkdownFieldTestStub : MarkdownFieldLive

export const MARKDOWN_FIELD_COMPONENT_HANDLE = ComponentReplacementHandles.section('ui.inputs', 'MarkdownField')

function MarkdownField(props: MarkdownFieldProps) {
  const Editor = useRegisteredComponent(MARKDOWN_FIELD_COMPONENT_HANDLE, MarkdownFieldBase)
  return (
    <div data-component-handle={MARKDOWN_FIELD_COMPONENT_HANDLE}>
      <Editor {...props} />
    </div>
  )
}

export default MarkdownField
