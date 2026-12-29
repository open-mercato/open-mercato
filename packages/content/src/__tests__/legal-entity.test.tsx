/**
 * @jest-environment jsdom
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as React from 'react'
import { render } from '@testing-library/react'
import PrivacyPage from '../modules/content/frontend/privacy/page'
import TermsPage from '../modules/content/frontend/terms/page'

jest.mock('next/link', () => {
  const React = require('react')
  return React.forwardRef(({ children, href, ...rest }: any, ref: React.ForwardedRef<HTMLAnchorElement>) => (
    <a href={typeof href === 'string' ? href : href?.toString?.()} ref={ref} {...rest}>
      {children}
    </a>
  ))
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('next/headers', () => ({
  headers: jest.fn(async () => null),
}))

jest.mock('../modules/content/lib/publicPageResolver', () => {
  const { resolveSampleDocument } = require('../modules/content/lib/sampleDocuments')
  return {
    resolvePublicLegalPage: jest.fn(async (kind: 'privacy' | 'terms') => {
      const sample = resolveSampleDocument(kind, null)
      return {
        kind,
        title: sample.title,
        markdown: sample.markdown,
        isSample: true,
        version: 0,
        effectiveAt: null,
        contentHash: sample.contentHash,
        siteName: null,
        locale: 'en',
        hostClass: 'unknown',
      }
    }),
  }
})

const currentVendorMarkers = [
  'Open Mercato',
  '0001253104',
  '545230330',
  'PL8982336029',
  'PLN 80,000.00',
  'info@openmercato.com',
  'Wyspa Słodowa',
  'openmercato.com',
]
const registrationIdentifiers = ['0001253104', '545230330', 'PL8982336029']
const shareCapital = 'PLN 80,000.00'
const supersededIdentity = ['CT Tornado', 'CTT', '873910', 'PL8982262377', 'catchthetornado.com']

const repoRoot = join(__dirname, '..', '..', '..', '..')
const legalDocuments = [
  'SECURITY.md',
  'apps/docs/cla.md',
  'packages/enterprise/LICENSE.md',
  '.ai/specs/LICENSE.md',
]

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === '.next' ||
      entry.name === '__tests__' ||
      entry.name === '__integration__'
    ) {
      continue
    }
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(full, out)
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

async function renderedFullText(pageFn: () => Promise<React.ReactElement>): Promise<string> {
  const element = await pageFn()
  const { container } = render(element)
  return container.textContent ?? ''
}

describe.each([
  ['Terms of Service', TermsPage],
  ['Privacy Policy', PrivacyPage],
])('%s neutral default lock', (_name, PageComponent) => {
  let text = ''

  beforeEach(async () => {
    text = await renderedFullText(PageComponent)
  })

  it('displays the placeholder sample banner when unconfigured', () => {
    expect(text).toContain('Sample document — replace before production')
  })

  it('contains no current vendor identity markers', () => {
    for (const marker of currentVendorMarkers) {
      expect(text).not.toContain(marker)
    }
  })

  it('contains no superseded vendor identity markers', () => {
    for (const marker of supersededIdentity) {
      expect(text).not.toContain(marker)
    }
  })
})

describe('deployment config isolation', () => {
  it('no runtime module source file references config/legal/', () => {
    const roots = [join(repoRoot, 'packages'), join(repoRoot, 'apps', 'mercato', 'src')]
    const offenders: string[] = []
    for (const root of roots) {
      for (const file of collectSourceFiles(root)) {
        const content = readFileSync(file, 'utf8')
        if (content.includes('config/legal/')) {
          offenders.push(file)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})

describe('legal documents', () => {
  it.each(legalDocuments)('%s no longer references the superseded entity', (relativePath) => {
    const contents = readFileSync(join(repoRoot, relativePath), 'utf8')
    for (const marker of supersededIdentity) {
      expect(contents).not.toContain(marker)
    }
  })

  it('records the current registration identifiers in the contributor licence agreement', () => {
    const contents = readFileSync(join(repoRoot, 'apps/docs/cla.md'), 'utf8')
    expect(contents).toContain('Open Mercato spółka z o.o.')
    for (const identifier of registrationIdentifiers) {
      expect(contents).toContain(identifier)
    }
    expect(contents).toContain(shareCapital)
  })
})
