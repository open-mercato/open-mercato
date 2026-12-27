/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { AttachmentVisualPreview } from '../AttachmentVisualPreview'

describe('AttachmentVisualPreview', () => {
  it('renders the placeholder icon without an img tag for non-image MIME types even when thumbnailUrl is present', () => {
    render(
      <AttachmentVisualPreview
        fileName="base-sample.pdf"
        mimeType="application/pdf"
        thumbnailUrl="/api/attachments/image/att-1/base-sample.pdf?width=320&height=320"
      />,
    )

    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.getByText('PDF')).toBeInTheDocument()
  })

  it('renders the thumbnail image for image MIME types and falls back to the placeholder on load error', () => {
    render(
      <AttachmentVisualPreview
        fileName="photo.png"
        mimeType="image/png"
        thumbnailUrl="/api/attachments/image/att-2/photo.png?width=320&height=320"
      />,
    )

    const img = screen.getByRole('img', { name: 'photo.png' })
    expect(img).toHaveAttribute('src', '/api/attachments/image/att-2/photo.png?width=320&height=320')

    fireEvent.error(img)
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.getByText('PNG')).toBeInTheDocument()
  })

  it('renders the thumbnail image when mimeType is omitted', () => {
    render(
      <AttachmentVisualPreview
        fileName="preview.jpg"
        thumbnailUrl="/api/attachments/image/att-3/preview.jpg?width=320&height=320"
      />,
    )

    expect(screen.getByRole('img', { name: 'preview.jpg' })).toHaveAttribute(
      'src',
      '/api/attachments/image/att-3/preview.jpg?width=320&height=320',
    )
  })
})
