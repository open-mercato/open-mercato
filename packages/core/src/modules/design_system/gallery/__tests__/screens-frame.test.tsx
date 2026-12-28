/** @jest-environment jsdom */
import * as React from 'react'
import { cleanup, render } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { ScreenFrame } from '../demos/screens/frame'
import { EntryCard } from '../components/EntryCard'
import { entries as screenEntries } from '../entries/screens'

afterEach(cleanup)

describe('ScreenFrame', () => {
  it('fills its host stage without painting an unpadded opaque bg-background surface', () => {
    const { container } = render(
      <ScreenFrame>
        <div>Content</div>
      </ScreenFrame>,
    )

    const frame = container.querySelector('[data-slot="screen-frame"]')
    expect(frame).not.toBeNull()
    expect(frame).toHaveClass('relative', 'w-full', 'min-w-0', 'transform-gpu', 'text-foreground')
    expect(frame).not.toHaveClass('bg-background')
  })

  it('applies width presets and forwards className to the inner screen page', () => {
    const { container, rerender } = render(
      <ScreenFrame width="narrow" className="pb-24">
        <div>Form</div>
      </ScreenFrame>,
    )

    const page = container.querySelector('[data-slot="screen-page"]')
    expect(page).not.toBeNull()
    expect(page).toHaveClass('mx-auto', 'flex', 'w-full', 'flex-col', 'gap-section', 'max-w-3xl', 'pb-24')

    rerender(
      <ScreenFrame width="default">
        <div>Detail</div>
      </ScreenFrame>,
    )
    expect(container.querySelector('[data-slot="screen-page"]')).toHaveClass('max-w-5xl')

    rerender(
      <ScreenFrame>
        <div>List</div>
      </ScreenFrame>,
    )
    expect(container.querySelector('[data-slot="screen-page"]')).toHaveClass('max-w-7xl')
  })

  it('renders every screens overview card inside EntryCard without an unpadded bg-background box', () => {
    for (const entry of screenEntries) {
      const { container, unmount } = render(
        <I18nProvider locale="en" dict={{}}>
          <EntryCard entry={entry} summary summaryPreview fullWidth href={`/backend/design-system?family=screens&entry=${entry.id}`} />
        </I18nProvider>,
      )

      const frame = container.querySelector('[data-slot="screen-frame"]')
      expect(frame).not.toBeNull()
      expect(frame).toHaveClass('relative', 'w-full', 'min-w-0', 'transform-gpu')
      expect(frame).not.toHaveClass('bg-background')
      unmount()
    }
  })
})
