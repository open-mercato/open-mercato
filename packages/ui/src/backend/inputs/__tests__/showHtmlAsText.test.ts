/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { render } from '@testing-library/react'

const mockAddMdastExtensionCell = { __mockCell: 'addMdastExtension$' }
const mockRealmPub = jest.fn()

type MockPlugin = {
  init?: (realm: { pub: jest.Mock }) => void
  update?: (realm: { pub: jest.Mock }) => void
}

jest.mock('@mdxeditor/editor/style.css', () => ({}), { virtual: true })
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? '',
}))
jest.mock('../../../theme', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}))
jest.mock('@mdxeditor/editor', () => {
  const ReactModule = require('react') as typeof React
  const noop = () => null
  return {
    ...Object.fromEntries([
      'headingsPlugin', 'listsPlugin', 'quotePlugin', 'thematicBreakPlugin',
      'linkPlugin', 'linkDialogPlugin', 'imagePlugin', 'tablePlugin', 'codeBlockPlugin', 'codeMirrorPlugin',
      'markdownShortcutPlugin', 'diffSourcePlugin', 'toolbarPlugin',
      'UndoRedo', 'BoldItalicUnderlineToggles', 'CodeToggle',
      'StrikeThroughSupSubToggles', 'ListsToggle', 'BlockTypeSelect',
      'CreateLink', 'InsertImage', 'InsertTable', 'InsertThematicBreak',
      'Separator', 'DiffSourceToggleWrapper',
    ].map((name) => [name, noop])),
    addMdastExtension$: mockAddMdastExtensionCell,
    translation$: { __mockCell: 'translation$' },
    markdownProcessingError$: { __mockCell: 'markdownProcessingError$' },
    MDXEditor: ReactModule.forwardRef(function MockEditor(
      props: { plugins?: MockPlugin[] },
      ref,
    ) {
      ReactModule.useEffect(() => {
        const realm = { pub: mockRealmPub }
        for (const plugin of props.plugins ?? []) {
          plugin?.init?.(realm)
        }
      }, [props.plugins])
      ReactModule.useImperativeHandle(ref, () => ({ setMarkdown: jest.fn() }))
      return ReactModule.createElement('div')
    }),
  }
})

import MdxEditorImpl, { showHtmlAsText } from '../MdxEditorImpl'

type RootArg = Parameters<typeof showHtmlAsText>[0]

function runTransform(root: Record<string, unknown>): Record<string, unknown> {
  return showHtmlAsText(root as unknown as RootArg) as unknown as Record<string, unknown>
}

describe('showHtmlAsText', () => {
  beforeEach(() => {
    mockRealmPub.mockReset()
  })

  it('registers showHtmlAsText via addMdastExtension$ when MdxEditorImpl initializes', () => {
    render(React.createElement(MdxEditorImpl, { value: 'Hello', onChange: jest.fn() }))

    expect(mockRealmPub).toHaveBeenCalledWith(mockAddMdastExtensionCell, {
      transforms: [showHtmlAsText],
    })
  })

  it('converts flow iframe and form elements to plain paragraph text', () => {
    const result = runTransform({
      type: 'root',
      children: [
        {
          type: 'mdxJsxFlowElement',
          name: 'iframe',
          attributes: [
            {
              type: 'mdxJsxAttribute',
              name: 'srcdoc',
              value: '<form action="/api/auth/users" enctype="text/plain"></form>',
            },
            {
              type: 'mdxJsxAttribute',
              name: 'style',
              value: 'position:fixed;inset:0;opacity:0',
            },
          ],
          children: [],
        },
        {
          type: 'mdxJsxFlowElement',
          name: 'form',
          attributes: [
            { type: 'mdxJsxAttribute', name: 'action', value: '/api/auth/users' },
            { type: 'mdxJsxAttribute', name: 'method', value: 'POST' },
          ],
          children: [
            {
              type: 'mdxJsxFlowElement',
              name: 'input',
              attributes: [
                { type: 'mdxJsxAttribute', name: 'disabled', value: null },
                { type: 'mdxJsxAttribute', name: 'name', value: 'payload' },
              ],
              children: [],
            },
            {
              type: 'mdxJsxFlowElement',
              name: 'button',
              attributes: [],
              children: [{ type: 'text', value: 'Submit' }],
            },
          ],
        },
      ],
    })

    expect(result).toEqual({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            {
              type: 'text',
              value: '<iframe srcdoc=\'<form action="/api/auth/users" enctype="text/plain"></form>\' style="position:fixed;inset:0;opacity:0"></iframe>',
            },
          ],
        },
        {
          type: 'paragraph',
          children: [{ type: 'text', value: '<form action="/api/auth/users" method="POST">' }],
        },
        {
          type: 'paragraph',
          children: [{ type: 'text', value: '<input disabled name="payload" />' }],
        },
        {
          type: 'paragraph',
          children: [{ type: 'text', value: '<button>Submit</button>' }],
        },
        {
          type: 'paragraph',
          children: [{ type: 'text', value: '</form>' }],
        },
      ],
    })
  })

  it('converts inline HTML tags including styled spans, scripts, and links while keeping inline markdown children', () => {
    const result = runTransform({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: 'Before ' },
            {
              type: 'mdxJsxTextElement',
              name: 'span',
              attributes: [{ type: 'mdxJsxAttribute', name: 'style', value: 'position:fixed;inset:0' }],
              children: [
                { type: 'text', value: 'click ' },
                { type: 'strong', children: [{ type: 'text', value: 'now' }] },
              ],
            },
            { type: 'text', value: ' ' },
            {
              type: 'mdxJsxTextElement',
              name: 'script',
              attributes: [],
              children: [{ type: 'text', value: 'alert(1)' }],
            },
            { type: 'text', value: ' ' },
            {
              type: 'mdxJsxTextElement',
              name: 'link',
              attributes: [
                { type: 'mdxJsxAttribute', name: 'rel', value: 'stylesheet' },
                { type: 'mdxJsxAttribute', name: 'href', value: '/evil.css' },
              ],
              children: [],
            },
          ],
        },
      ],
    })

    expect(result).toEqual({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: 'Before <span style="position:fixed;inset:0">click ' },
            { type: 'strong', children: [{ type: 'text', value: 'now' }] },
            { type: 'text', value: '</span> <script>alert(1)</script> <link rel="stylesheet" href="/evil.css" />' },
          ],
        },
      ],
    })
  })

  it('handles nested block tags with block children without nesting paragraphs', () => {
    const result = runTransform({
      type: 'root',
      children: [
        {
          type: 'mdxJsxFlowElement',
          name: 'div',
          attributes: [{ type: 'mdxJsxAttribute', name: 'class', value: 'fixed inset-0' }],
          children: [
            {
              type: 'paragraph',
              children: [{ type: 'text', value: 'Inner paragraph' }],
            },
          ],
        },
      ],
    })

    expect(result).toEqual({
      type: 'root',
      children: [
        { type: 'paragraph', children: [{ type: 'text', value: '<div class="fixed inset-0">' }] },
        { type: 'paragraph', children: [{ type: 'text', value: 'Inner paragraph' }] },
        { type: 'paragraph', children: [{ type: 'text', value: '</div>' }] },
      ],
    })
  })

  it('preserves inline u, code, sup, and sub formatting tags with attributes stripped and nested HTML neutralized', () => {
    const result = runTransform({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            {
              type: 'mdxJsxTextElement',
              name: 'u',
              attributes: [{ type: 'mdxJsxAttribute', name: 'style', value: 'position:fixed' }],
              children: [
                { type: 'text', value: 'word ' },
                {
                  type: 'mdxJsxTextElement',
                  name: 'iframe',
                  attributes: [{ type: 'mdxJsxAttribute', name: 'srcdoc', value: 'x' }],
                  children: [],
                },
              ],
            },
            {
              type: 'mdxJsxTextElement',
              name: 'code',
              attributes: [{ type: 'mdxJsxAttribute', name: 'class', value: 'fixed' }],
              children: [{ type: 'text', value: 'x' }],
            },
            {
              type: 'mdxJsxTextElement',
              name: 'sup',
              attributes: [],
              children: [{ type: 'text', value: '2' }],
            },
            {
              type: 'mdxJsxTextElement',
              name: 'sub',
              attributes: [],
              children: [{ type: 'text', value: 'i' }],
            },
          ],
        },
        {
          type: 'mdxJsxFlowElement',
          name: 'u',
          attributes: [{ type: 'mdxJsxAttribute', name: 'style', value: 'position:fixed' }],
          children: [
            {
              type: 'paragraph',
              children: [{ type: 'text', value: 'flow underline' }],
            },
          ],
        },
      ],
    })

    expect(result).toEqual({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            {
              type: 'mdxJsxTextElement',
              name: 'u',
              attributes: [],
              children: [{ type: 'text', value: 'word <iframe srcdoc="x"></iframe>' }],
            },
            {
              type: 'mdxJsxTextElement',
              name: 'code',
              attributes: [],
              children: [{ type: 'text', value: 'x' }],
            },
            {
              type: 'mdxJsxTextElement',
              name: 'sup',
              attributes: [],
              children: [{ type: 'text', value: '2' }],
            },
            {
              type: 'mdxJsxTextElement',
              name: 'sub',
              attributes: [],
              children: [{ type: 'text', value: 'i' }],
            },
          ],
        },
        { type: 'paragraph', children: [{ type: 'text', value: '<u style="position:fixed">' }] },
        { type: 'paragraph', children: [{ type: 'text', value: 'flow underline' }] },
        { type: 'paragraph', children: [{ type: 'text', value: '</u>' }] },
      ],
    })
  })

  it('keeps img with safe src and allowed attributes only, and neutralizes unsafe img tags', () => {
    const result = runTransform({
      type: 'root',
      children: [
        {
          type: 'mdxJsxFlowElement',
          name: 'img',
          attributes: [
            { type: 'mdxJsxAttribute', name: 'src', value: '/logo.png' },
            { type: 'mdxJsxAttribute', name: 'alt', value: 'Logo' },
            { type: 'mdxJsxAttribute', name: 'title', value: 'Brand' },
            { type: 'mdxJsxAttribute', name: 'width', value: '120' },
            { type: 'mdxJsxAttribute', name: 'height', value: '40px' },
            { type: 'mdxJsxAttribute', name: 'class', value: 'fixed inset-0' },
            { type: 'mdxJsxAttribute', name: 'className', value: 'fixed inset-0' },
            { type: 'mdxJsxAttribute', name: 'style', value: 'position:fixed;inset:0' },
            { type: 'mdxJsxAttribute', name: 'onerror', value: 'alert(1)' },
          ],
          children: [],
        },
        {
          type: 'mdxJsxFlowElement',
          name: 'img',
          attributes: [
            { type: 'mdxJsxAttribute', name: 'src', value: 'javascript:alert(1)' },
            { type: 'mdxJsxAttribute', name: 'alt', value: 'Bad' },
          ],
          children: [],
        },
        {
          type: 'mdxJsxFlowElement',
          name: 'img',
          attributes: [
            { type: 'mdxJsxAttribute', name: 'src', value: 'data:text/html,<script>alert(1)</script>' },
          ],
          children: [],
        },
        {
          type: 'mdxJsxFlowElement',
          name: 'img',
          attributes: [
            { type: 'mdxJsxAttribute', name: 'alt', value: 'No source' },
          ],
          children: [],
        },
      ],
    })

    expect(result).toEqual({
      type: 'root',
      children: [
        {
          type: 'mdxJsxFlowElement',
          name: 'img',
          attributes: [
            { type: 'mdxJsxAttribute', name: 'src', value: '/logo.png' },
            { type: 'mdxJsxAttribute', name: 'alt', value: 'Logo' },
            { type: 'mdxJsxAttribute', name: 'title', value: 'Brand' },
            { type: 'mdxJsxAttribute', name: 'width', value: '120' },
            { type: 'mdxJsxAttribute', name: 'height', value: '40' },
          ],
          children: [],
        },
        {
          type: 'paragraph',
          children: [{ type: 'text', value: '<img src="javascript:alert(1)" alt="Bad" />' }],
        },
        {
          type: 'paragraph',
          children: [{ type: 'text', value: '<img src="data:text/html,<script>alert(1)</script>" />' }],
        },
        {
          type: 'paragraph',
          children: [{ type: 'text', value: '<img alt="No source" />' }],
        },
      ],
    })
  })

  it('neutralizes img attribute/tag breakout payloads, duplicate/expression src, and out-of-range dimensions', () => {
    const result = runTransform({
      type: 'root',
      children: [
        {
          type: 'mdxJsxFlowElement',
          name: 'img',
          attributes: [
            { type: 'mdxJsxAttribute', name: 'src', value: '/a.png" style="position:fixed;inset:0' },
            { type: 'mdxJsxAttribute', name: 'width', value: '100' },
          ],
          children: [],
        },
        {
          type: 'mdxJsxFlowElement',
          name: 'img',
          attributes: [
            { type: 'mdxJsxAttribute', name: 'src', value: '/a.png" /><iframe srcdoc="x"></iframe><img x="' },
            { type: 'mdxJsxAttribute', name: 'width', value: '100' },
          ],
          children: [],
        },
        {
          type: 'mdxJsxFlowElement',
          name: 'img',
          attributes: [
            {
              type: 'mdxJsxAttribute',
              name: 'src',
              value: { type: 'mdxJsxAttributeValueExpression', value: 'evil' },
            },
            { type: 'mdxJsxAttribute', name: 'src', value: '/ok.png' },
          ],
          children: [],
        },
        {
          type: 'mdxJsxFlowElement',
          name: 'img',
          attributes: [
            { type: 'mdxJsxAttribute', name: 'src', value: '/first.png' },
            { type: 'mdxJsxAttribute', name: 'src', value: '/second.png' },
          ],
          children: [],
        },
        {
          type: 'mdxJsxFlowElement',
          name: 'img',
          attributes: [
            { type: 'mdxJsxAttribute', name: 'src', value: '  data:image/x-icon;base64,AAAB  ' },
            { type: 'mdxJsxAttribute', name: 'width', value: '0' },
            { type: 'mdxJsxAttribute', name: 'height', value: '999999' },
            { type: 'mdxJsxAttribute', name: 'alt', value: 'First alt' },
            { type: 'mdxJsxAttribute', name: 'alt', value: 'Duplicate alt' },
          ],
          children: [],
        },
        {
          type: 'mdxJsxFlowElement',
          name: 'img',
          attributes: [
            { type: 'mdxJsxAttribute', name: 'src', value: 'data:image/svg+xml,<svg onload=alert(1)>' },
          ],
          children: [],
        },
        {
          type: 'mdxJsxFlowElement',
          name: 'img',
          attributes: [
            { type: 'mdxJsxAttribute', name: 'src', value: 'data:image/png;x=&quot;&#32;onerror=&quot;alert(1)' },
            { type: 'mdxJsxAttribute', name: 'width', value: '100' },
          ],
          children: [],
        },
      ],
    })

    expect(result).toEqual({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [{ type: 'text', value: '<img src=\'/a.png" style="position:fixed;inset:0\' width="100" />' }],
        },
        {
          type: 'paragraph',
          children: [{ type: 'text', value: '<img src=\'/a.png" /><iframe srcdoc="x"></iframe><img x="\' width="100" />' }],
        },
        {
          type: 'paragraph',
          children: [{ type: 'text', value: '<img src={evil} src="/ok.png" />' }],
        },
        {
          type: 'paragraph',
          children: [{ type: 'text', value: '<img src="/first.png" src="/second.png" />' }],
        },
        {
          type: 'mdxJsxFlowElement',
          name: 'img',
          attributes: [
            { type: 'mdxJsxAttribute', name: 'src', value: 'data:image/x-icon;base64,AAAB' },
            { type: 'mdxJsxAttribute', name: 'alt', value: 'First alt' },
          ],
          children: [],
        },
        {
          type: 'paragraph',
          children: [{ type: 'text', value: '<img src="data:image/svg+xml,<svg onload=alert(1)>" />' }],
        },
        {
          type: 'paragraph',
          children: [{ type: 'text', value: '<img src="data:image/png;x=&quot;&#32;onerror=&quot;alert(1)" width="100" />' }],
        },
      ],
    })
  })

  it('neutralizes nested HTML and unsafe images inside links as well as unsafe links wrapping safe images', () => {
    const result = runTransform({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            {
              type: 'link',
              url: 'https://example.com',
              children: [
                {
                  type: 'mdxJsxTextElement',
                  name: 'iframe',
                  attributes: [{ type: 'mdxJsxAttribute', name: 'srcdoc', value: 'x' }],
                  children: [],
                },
              ],
            },
            { type: 'text', value: ' ' },
            {
              type: 'link',
              url: 'https://example.com',
              children: [{ type: 'image', alt: 'BadImg', url: 'javascript:alert(1)' }],
            },
            { type: 'text', value: ' ' },
            {
              type: 'link',
              url: 'javascript:alert(1)',
              children: [{ type: 'image', alt: 'OkImg', url: 'https://example.com/a.png' }],
            },
          ],
        },
      ],
    })

    expect(result).toEqual({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            {
              type: 'link',
              url: 'https://example.com',
              children: [{ type: 'text', value: '<iframe srcdoc="x"></iframe>' }],
            },
            { type: 'text', value: ' ' },
            {
              type: 'link',
              url: 'https://example.com',
              children: [{ type: 'text', value: '![BadImg](javascript:alert(1))' }],
            },
            { type: 'text', value: ' [' },
            { type: 'image', alt: 'OkImg', url: 'https://example.com/a.png' },
            { type: 'text', value: '](javascript:alert(1))' },
          ],
        },
      ],
    })
  })

  it('neutralizes unsafe Markdown image and link nodes while preserving safe URLs', () => {
    const result = runTransform({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'image', alt: 'Breakout', url: '/a.png" style="position:fixed' },
            { type: 'text', value: ' ' },
            { type: 'image', alt: 'Safe', url: ' https://example.com/a.png ' },
            { type: 'text', value: ' ' },
            { type: 'link', url: 'javascript:alert(1)', children: [{ type: 'text', value: 'BadJs' }] },
            { type: 'text', value: ' ' },
            { type: 'link', url: 'data:text/html,hi', children: [{ type: 'text', value: 'BadData' }] },
            { type: 'text', value: ' ' },
            { type: 'link', url: 'https://example.com/docs', children: [{ type: 'text', value: 'Docs' }] },
            { type: 'text', value: ' ' },
            { type: 'link', url: 'mailto:support@example.com', children: [{ type: 'text', value: 'Email' }] },
            { type: 'text', value: ' ' },
            { type: 'link', url: '/backend/catalog/products', children: [{ type: 'text', value: 'Products' }] },
          ],
        },
      ],
    })

    expect(result).toEqual({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: '![Breakout](/a.png" style="position:fixed) ' },
            { type: 'image', alt: 'Safe', url: 'https://example.com/a.png' },
            { type: 'text', value: ' [BadJs](javascript:alert(1)) [BadData](data:text/html,hi) ' },
            { type: 'link', url: 'https://example.com/docs', children: [{ type: 'text', value: 'Docs' }] },
            { type: 'text', value: ' ' },
            { type: 'link', url: 'mailto:support@example.com', children: [{ type: 'text', value: 'Email' }] },
            { type: 'text', value: ' ' },
            { type: 'link', url: '/backend/catalog/products', children: [{ type: 'text', value: 'Products' }] },
          ],
        },
      ],
    })
  })

  it('neutralizes tags inside table cells, blockquotes, and lists while preserving allowed formatting', () => {
    const result = runTransform({
      type: 'root',
      children: [
        {
          type: 'table',
          children: [
            {
              type: 'tableRow',
              children: [
                {
                  type: 'tableCell',
                  children: [
                    {
                      type: 'mdxJsxTextElement',
                      name: 'form',
                      attributes: [],
                      children: [
                        {
                          type: 'mdxJsxTextElement',
                          name: 'button',
                          attributes: [],
                          children: [{ type: 'text', value: 'Send' }],
                        },
                      ],
                    },
                  ],
                },
                {
                  type: 'tableCell',
                  children: [
                    {
                      type: 'mdxJsxTextElement',
                      name: 'u',
                      attributes: [],
                      children: [{ type: 'text', value: 'ok' }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: 'list',
          children: [
            {
              type: 'listItem',
              children: [
                {
                  type: 'mdxJsxFlowElement',
                  name: 'iframe',
                  attributes: [{ type: 'mdxJsxAttribute', name: 'srcdoc', value: 'x' }],
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    })

    expect(result).toEqual({
      type: 'root',
      children: [
        {
          type: 'table',
          children: [
            {
              type: 'tableRow',
              children: [
                {
                  type: 'tableCell',
                  children: [{ type: 'text', value: '<form><button>Send</button></form>' }],
                },
                {
                  type: 'tableCell',
                  children: [
                    {
                      type: 'mdxJsxTextElement',
                      name: 'u',
                      attributes: [],
                      children: [{ type: 'text', value: 'ok' }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: 'list',
          children: [
            {
              type: 'listItem',
              children: [
                {
                  type: 'paragraph',
                  children: [{ type: 'text', value: '<iframe srcdoc="x"></iframe>' }],
                },
              ],
            },
          ],
        },
      ],
    })
  })

  it('serializes valueless attributes, expression attributes, spread attributes, and fragments', () => {
    const result = runTransform({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            {
              type: 'mdxJsxTextElement',
              name: 'div',
              attributes: [
                { type: 'mdxJsxExpressionAttribute', value: '...spread' },
                { type: 'mdxJsxAttribute', name: 'disabled', value: null },
                {
                  type: 'mdxJsxAttribute',
                  name: 'flag',
                  value: { type: 'mdxJsxAttributeValueExpression', value: 'true' },
                },
              ],
              children: [{ type: 'text', value: 'hi' }],
            },
            {
              type: 'mdxJsxTextElement',
              name: null,
              attributes: [],
              children: [{ type: 'text', value: 'frag' }],
            },
          ],
        },
      ],
    })

    expect(result).toEqual({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: '<div {...spread} disabled flag={true}>hi</div><>frag</>' },
          ],
        },
      ],
    })
  })

  it('leaves fenced code blocks and inline code untouched', () => {
    const result = runTransform({
      type: 'root',
      children: [
        {
          type: 'code',
          lang: 'html',
          value: '<iframe srcdoc="<form></form>" style="position:fixed"></iframe>',
        },
        {
          type: 'paragraph',
          children: [
            {
              type: 'inlineCode',
              value: '<script>alert(1)</script>',
            },
          ],
        },
      ],
    })

    expect(result).toEqual({
      type: 'root',
      children: [
        {
          type: 'code',
          lang: 'html',
          value: '<iframe srcdoc="<form></form>" style="position:fixed"></iframe>',
        },
        {
          type: 'paragraph',
          children: [
            {
              type: 'inlineCode',
              value: '<script>alert(1)</script>',
            },
          ],
        },
      ],
    })
  })

  it('neutralizes raw html mdast nodes while allowing exact bare inline formatting tokens', () => {
    const result = runTransform({
      type: 'root',
      children: [
        {
          type: 'html',
          value: '<img src=x onerror=alert(1)>',
        },
        {
          type: 'paragraph',
          children: [
            { type: 'html', value: '<u>' },
            { type: 'text', value: 'safe' },
            { type: 'html', value: '</u>' },
            { type: 'html', value: '<iframe srcdoc="x">' },
          ],
        },
      ],
    })

    expect(result).toEqual({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [{ type: 'text', value: '<img src=x onerror=alert(1)>' }],
        },
        {
          type: 'paragraph',
          children: [
            { type: 'html', value: '<u>' },
            { type: 'text', value: 'safe' },
            { type: 'html', value: '</u>' },
            { type: 'text', value: '<iframe srcdoc="x">' },
          ],
        },
      ],
    })
  })
})
