/** @jest-environment node */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import packageMetadata from '../../package.json'
import { ocrProvider } from '../index'
import { CONFORMANCE_SAMPLE_PNG, hasOcrConformanceSandbox, verifyOcrProviderConformance } from '@open-mercato/shared/lib/ocr/conformance'

describe('@open-mercato/enterprise-ocr-provider-claude', () => {
  it('passes shared conformance in Anthropic Messages API mode', async () => {
    const fetchImpl: typeof fetch = async (url, init) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('x-api-key')).toBe('sk-ant-test')
      expect(headers.get('anthropic-version')).toBe('2023-06-01')
      if (String(url).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'claude-haiku-4-5' }] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ content: [{ type: 'text', text: '  Claude Extracted Document  ' }] }),
        { status: 200 },
      )
    }

    await verifyOcrProviderConformance({
      packageMetadata,
      provider: ocrProvider,
      validSettings: () => ({
        mode: 'api' as const,
        apiKey: 'sk-ant-test',
        baseUrl: 'https://api.anthropic.com',
        model: 'claude-haiku-4-5',
        maxTokens: 4096,
        binary: 'claude',
        timeoutMs: 5_000,
        maxOutputBytes: 1024 * 1024,
        allowPrivate: true,
        fetchImpl,
      }),
      invalidSettings: { mode: 'api' },
      expectedTextSubstring: 'Claude Extracted Document',
    })
  })

  it('executes hardened headless CLI mode without inheriting server secrets', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-claude-cli-test-'))
    const prevDbUrl = process.env.DATABASE_URL
    process.env.DATABASE_URL = 'postgres://must-never-leak'
    try {
      const fakeBin = path.join(tmpDir, 'fake-claude.sh')
      fs.writeFileSync(
        fakeBin,
        `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "claude 2.0.0"
  exit 0
fi
if [ -n "$DATABASE_URL" ]; then
  echo "LEAKED_DB_URL" >&2
  exit 2
fi
echo "  Claude CLI OCR Output  "
`,
        { mode: 0o755 },
      )
      const parsed = ocrProvider.settingsSchema.safeParse({
        mode: 'cli',
        binary: fakeBin,
        model: 'claude-haiku-4-5',
      })
      expect(parsed.success).toBe(true)
      if (!parsed.success) return
      const instance = await ocrProvider.create(parsed.data, {
        signal: new AbortController().signal,
        deadlineMs: 5_000,
        enterpriseEnabled: true,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      })
      const input = {
        image: CONFORMANCE_SAMPLE_PNG,
        mediaType: 'image/png',
        signal: new AbortController().signal,
        maxOutputChars: 1000,
      }
      if (!hasOcrConformanceSandbox()) {
        await expect(instance.recognizePage(input)).rejects.toMatchObject({ code: 'unavailable' })
        return
      }
      await instance.probe?.({ signal: input.signal, deadlineMs: 5_000 })
      await expect(instance.recognizePage(input)).resolves.toMatchObject({ text: 'Claude CLI OCR Output' })
    } finally {
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = prevDbUrl
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
