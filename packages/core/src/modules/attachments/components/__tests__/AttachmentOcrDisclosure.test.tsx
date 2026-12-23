/** @jest-environment jsdom */

import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AttachmentOcrDisclosure } from '../AttachmentOcrDisclosure'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string, params?: Record<string, string>) => {
    let text = fallback ?? _key
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replace(`{{${k}}}`, v)
      }
    }
    return text
  },
}))

describe('AttachmentOcrDisclosure', () => {
  it('renders on-host processing disclosure without external egress text', () => {
    const html = renderToStaticMarkup(
      <AttachmentOcrDisclosure
        snapshot={{
          mode: 'explicit',
          status: 'ready',
          providerId: 'open-mercato/ollama',
          label: 'Ollama (qwen4:latest)',
          packageName: '@open-mercato/enterprise-ocr-provider-ollama',
          packageVersion: '0.11.0',
          processingLocation: 'on-host',
          acceptsPartitionModelOverride: false,
          reasonCode: null,
        }}
      />,
    )
    expect(html).toContain('data-ocr-status="on-host"')
    expect(html).toContain('Ollama (qwen4:latest)')
    expect(html).toContain('locally on this deployment')
  })

  it('renders external disclosure for external providers', () => {
    const html = renderToStaticMarkup(
      <AttachmentOcrDisclosure
        snapshot={{
          mode: 'default',
          status: 'ready',
          providerId: 'open-mercato/openai',
          label: 'OpenAI Vision',
          packageName: '@open-mercato/ocr-provider-openai',
          packageVersion: '0.11.0',
          processingLocation: 'external',
          acceptsPartitionModelOverride: true,
          reasonCode: null,
        }}
      />,
    )
    expect(html).toContain('data-ocr-status="external"')
    expect(html).toContain('OpenAI Vision')
  })

  it('renders warning disclosures for disabled and unavailable states', () => {
    const disabledHtml = renderToStaticMarkup(
      <AttachmentOcrDisclosure
        snapshot={{
          mode: 'off',
          status: 'disabled',
          providerId: null,
          label: null,
          packageName: null,
          packageVersion: null,
          processingLocation: null,
          acceptsPartitionModelOverride: false,
          reasonCode: 'disabled_by_operator',
        }}
      />,
    )
    expect(disabledHtml).toContain('data-ocr-status="disabled"')
    expect(disabledHtml).toContain('OM_DOCUMENT_OCR_PROVIDER=off')

    const unavailableHtml = renderToStaticMarkup(
      <AttachmentOcrDisclosure
        snapshot={{
          mode: 'explicit',
          status: 'unavailable',
          providerId: 'open-mercato/tesseract',
          label: 'Tesseract (On-Host)',
          packageName: '@open-mercato/enterprise-ocr-provider-tesseract',
          packageVersion: '0.11.0',
          processingLocation: 'on-host',
          acceptsPartitionModelOverride: false,
          reasonCode: 'invalid_settings',
        }}
      />,
    )
    expect(unavailableHtml).toContain('data-ocr-status="unavailable"')
    expect(unavailableHtml).toContain('missing required deployment settings')

    const enterpriseRequiredHtml = renderToStaticMarkup(
      <AttachmentOcrDisclosure
        snapshot={{
          mode: 'explicit',
          status: 'unavailable',
          providerId: 'open-mercato/ollama',
          label: 'Ollama (Qwen / Open-Source VLM)',
          packageName: '@open-mercato/enterprise-ocr-provider-ollama',
          packageVersion: '0.11.0',
          processingLocation: 'on-host',
          acceptsPartitionModelOverride: false,
          reasonCode: 'edition_unavailable',
        }}
      />,
    )
    expect(enterpriseRequiredHtml).toContain('data-ocr-status="unavailable"')
    expect(enterpriseRequiredHtml).toContain('OM_ENABLE_ENTERPRISE_MODULES=true')
  })
})
