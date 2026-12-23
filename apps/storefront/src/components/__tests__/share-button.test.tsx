import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { Toast } from '@open-mercato/storefront-ui/primitives/toast'
import { ShareButton } from '@/components/share-button'

function renderButton() {
  render(<Toast.Provider dismissLabel="Dismiss"><ShareButton name="Guji Hambela" /></Toast.Provider>)
  return screen.getByRole('button', { name: 'Share Guji Hambela' })
}

afterEach(() => {
  Reflect.deleteProperty(navigator, 'share')
  Reflect.deleteProperty(navigator, 'clipboard')
})

describe('ShareButton', () => {
  it('opens the share sheet where the device has one', () => {
    const share = jest.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'share', { value: share, configurable: true })
    fireEvent.click(renderButton())
    expect(share).toHaveBeenCalledWith({ title: 'Guji Hambela', url: window.location.href })
  })

  it('copies the address and says so where there is no share sheet', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    fireEvent.click(renderButton())
    expect(writeText).toHaveBeenCalledWith(window.location.href)
    expect(await screen.findByText('Link copied')).toBeInTheDocument()
  })

  it('says when the address could not be copied', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: jest.fn().mockRejectedValue(new Error('denied')) }, configurable: true })
    fireEvent.click(renderButton())
    expect(await screen.findByText('Could not copy the link')).toBeInTheDocument()
  })
})
