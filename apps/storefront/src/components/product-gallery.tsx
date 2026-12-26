'use client'

import * as React from 'react'
import { AspectRatio } from '@open-mercato/storefront-ui/primitives/aspect-ratio'
import { Badge } from '@open-mercato/storefront-ui/primitives/badge'

const EAGER_IMAGES = 2

export type GalleryItem = { url: string; alt: string; kind?: 'image' | 'video'; posterUrl?: string | null }

export type ProductGalleryProps = {
  images: GalleryItem[]
  label: string
  /** Short feature labels laid over the first photo. */
  highlights?: string[]
  /** Save and share, laid over the top corner. */
  actions?: React.ReactNode
}

/** Phones swipe through the photos one at a time, tablets see two with the next one peeking; from `lg` they sit in a two-column grid that touches the page edge. */
export function ProductGallery({ images, label, highlights = [], actions }: ProductGalleryProps) {
  const [active, setActive] = React.useState(0)
  const onScroll = React.useCallback((event: React.UIEvent<HTMLUListElement>) => {
    const { scrollLeft, clientWidth } = event.currentTarget
    if (clientWidth > 0) setActive(Math.round(Math.abs(scrollLeft) / clientWidth))
  }, [])

  const overlays = (
    <>
      {highlights.length ? (
        <ul className="pointer-events-none absolute left-sf-gutter-sm top-3 flex flex-col items-start gap-1.5 sm:left-sf-gutter-md sm:top-4 2xl:left-4">
          {highlights.map((highlight) => <li key={highlight}><Badge variant="neutral">{highlight}</Badge></li>)}
        </ul>
      ) : null}
      {actions ? <div className="absolute right-3 top-3 flex flex-col gap-2 sm:right-4 sm:top-4">{actions}</div> : null}
    </>
  )

  if (!images.length) return <div className="relative"><AspectRatio ratio={4 / 5} className="bg-sf-surface" />{overlays}</div>
  const single = images.length === 1

  return (
    <div className="relative">
      <ul
        aria-label={label}
        tabIndex={images.length > 1 ? 0 : undefined}
        onScroll={onScroll}
        style={{ scrollbarWidth: 'none' }}
        className={`flex snap-x snap-mandatory overflow-x-auto outline-none focus-visible:shadow-focus lg:overflow-visible ${single ? 'bg-sf-surface lg:justify-center' : 'lg:grid lg:grid-cols-2 lg:gap-0.5'}`}
      >
        {images.map((image, index) => (
          <li key={image.url} className={`w-full shrink-0 snap-start ${single ? 'sm:max-w-160' : 'sm:w-5/12 lg:w-auto'}`}>
            <AspectRatio ratio={4 / 5} className="bg-sf-surface">
              {image.kind === 'video' ? (
                <video src={image.url} poster={image.posterUrl ?? undefined} aria-label={image.alt} controls playsInline preload="none" className="size-full object-cover" />
              ) : (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={image.url}
                  alt={image.alt}
                  loading={index < EAGER_IMAGES ? 'eager' : 'lazy'}
                  fetchPriority={index === 0 ? 'high' : undefined}
                  decoding="async"
                  className={single ? 'size-full object-contain' : 'size-full object-cover'}
                />
              )}
            </AspectRatio>
          </li>
        ))}
      </ul>
      {overlays}
      {images.length > 1 ? (
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-4 mx-auto flex w-fit gap-1.5 rounded-sf-button bg-sf-surface px-3 py-2 sm:hidden">
          {images.map((image, index) => <span key={image.url} className={`size-1.5 rounded-full ${index === active ? 'bg-foreground' : 'bg-border'}`} />)}
        </div>
      ) : null}
    </div>
  )
}
