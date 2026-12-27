import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { ContentPageBody } from '@/components/content-page-body'

describe('ContentPageBody', () => {
  it('renders an html body with its headings under the page title', () => {
    render(<ContentPageBody body={{ format: 'html', value: '<h1>Who we are</h1><p>Ziarno</p>' }} fallback="Cannot show" />)
    expect(screen.getByRole('heading', { level: 2, name: 'Who we are' })).toBeInTheDocument()
    expect(screen.queryByText('Cannot show')).not.toBeInTheDocument()
  })

  it('shows the fallback and nothing from the value for a format it does not know', () => {
    const report = jest.spyOn(console, 'error').mockImplementation(() => {})
    const { container } = render(<ContentPageBody body={{ format: 'mdx', value: '<img src="x" alt="planted">' }} fallback="Cannot show" />)
    expect(screen.getByText('Cannot show')).toBeInTheDocument()
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).not.toContain('planted')
    expect(report).toHaveBeenCalled()
    report.mockRestore()
  })

  it('shows the fallback for block content', () => {
    const report = jest.spyOn(console, 'error').mockImplementation(() => {})
    render(<ContentPageBody body={{ format: 'blocks', value: [{ type: 'hero', props: { title: 'Autumn roast' } }] }} fallback="Cannot show" />)
    expect(screen.getByText('Cannot show')).toBeInTheDocument()
    expect(screen.queryByText('Autumn roast')).not.toBeInTheDocument()
    report.mockRestore()
  })
})
