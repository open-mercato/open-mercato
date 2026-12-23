import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { TileOptions, TilePhoto, TilePhotoControls, TilePreviewFrame } from '@/components/tile-preview'

function renderTile(productKey: string) {
  return render(
    <TilePreviewFrame productKey={productKey}>
      <TilePhoto src="/first.jpg" eager={false} dimmed={false} />
      <TilePhotoControls name="Huila" />
      <a href="/products/huila">Huila</a>
      <TileOptions />
    </TilePreviewFrame>,
  )
}

function answerWith(body: unknown) {
  global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => body }) as unknown as typeof fetch
}

describe('tile preview', () => {
  it('asks once, on first focus, then flips through the photos and lists the option values', async () => {
    answerWith({ photos: ['/first.jpg', '/second.jpg'], option: { label: 'Size', values: [{ label: '250 g', available: true }, { label: '1 kg', available: false }] } })
    const { container } = renderTile('huila-two-photos')
    expect(screen.queryByRole('button', { name: 'Next photo: Huila' })).not.toBeInTheDocument()

    await act(async () => { screen.getByRole('link', { name: 'Huila' }).focus() })
    const next = await screen.findByRole('button', { name: 'Next photo: Huila' })
    expect(global.fetch).toHaveBeenCalledTimes(1)
    expect(global.fetch).toHaveBeenCalledWith('/api/product-preview?key=huila-two-photos')

    fireEvent.click(next)
    expect(container.querySelector('img')).toHaveAttribute('src', '/second.jpg')
    expect(screen.getByText('Photo 2 of 2')).toBeInTheDocument()
    fireEvent.click(next)
    expect(container.querySelector('img')).toHaveAttribute('src', '/first.jpg')

    const sizes = screen.getByRole('list', { name: 'Size' })
    expect(sizes).toHaveTextContent('250 g')
    expect(sizes).toHaveTextContent('1 kg, unavailable')
  })

  it('shows no arrows for a single photo and keeps the list photo when the request fails', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch
    const { container } = renderTile('huila-offline')
    await act(async () => { screen.getByRole('link', { name: 'Huila' }).focus() })
    await waitFor(() => expect(global.fetch).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: 'Next photo: Huila' })).not.toBeInTheDocument()
    expect(container.querySelector('img')).toHaveAttribute('src', '/first.jpg')
  })
})
