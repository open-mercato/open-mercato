'use client'

import * as React from 'react'
import { ChevronLeft, ChevronRight, ImageOff } from 'lucide-react'
import { Button } from '@open-mercato/storefront-ui/primitives/button'
import { VisuallyHidden } from '@open-mercato/storefront-ui/primitives/visually-hidden'
import type { TilePreview } from '@/lib/tile-preview'
import { useT } from './translations'

type TilePreviewState = { preview: TilePreview | null; index: number; step: (delta: number) => void }

const TilePreviewContext = React.createContext<TilePreviewState>({ preview: null, index: 0, step: () => {} })

const requests = new Map<string, Promise<TilePreview | null>>()

function loadPreview(productKey: string): Promise<TilePreview | null> {
  const known = requests.get(productKey)
  if (known) return known
  const request = fetch(`/api/product-preview?key=${encodeURIComponent(productKey)}`)
    .then((response) => (response.ok ? (response.json() as Promise<TilePreview>) : null))
    .catch(() => null)
  requests.set(productKey, request)
  return request
}

/**
 * The tile itself. The list carries one photo and no variants, so the rest is fetched the first time
 * a mouse enters the tile or keyboard focus lands in it, then kept for the rest of the visit.
 */
export function TilePreviewFrame({ productKey, className, children }: { productKey: string; className?: string; children: React.ReactNode }) {
  const [preview, setPreview] = React.useState<TilePreview | null>(null)
  const [index, setIndex] = React.useState(0)
  const asked = React.useRef(false)

  const ask = React.useCallback(() => {
    if (asked.current) return
    asked.current = true
    void loadPreview(productKey).then((loaded) => {
      if (!loaded) return
      loaded.photos.slice(1).forEach((url) => { new Image().src = url })
      setPreview(loaded)
    })
  }, [productKey])

  const count = preview?.photos.length ?? 0
  const step = React.useCallback((delta: number) => {
    if (count > 1) setIndex((current) => (current + delta + count) % count)
  }, [count])
  const value = React.useMemo(() => ({ preview, index, step }), [preview, index, step])

  return (
    <article
      className={className}
      onPointerEnter={(event) => { if (event.pointerType === 'mouse') ask() }}
      onFocus={ask}
    >
      <TilePreviewContext.Provider value={value}>{children}</TilePreviewContext.Provider>
    </article>
  )
}

/** The tile photo: the list photo until another one is chosen. */
export function TilePhoto({ src, eager, dimmed }: { src: string | null; eager: boolean; dimmed: boolean }) {
  const { preview, index } = React.useContext(TilePreviewContext)
  const shown = preview?.photos[index] ?? src
  if (!shown) return <span className="flex size-full items-center justify-center text-muted-foreground"><ImageOff aria-hidden="true" className="size-6" /></span>
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={shown}
      alt=""
      loading={eager ? 'eager' : 'lazy'}
      fetchPriority={eager ? 'high' : undefined}
      decoding="async"
      className={`size-full object-cover transition-transform duration-(--sf-motion-slow) group-hover:scale-105 ${dimmed ? 'opacity-60' : ''}`}
    />
  )
}

const ARROW = 'absolute top-1/2 -translate-y-1/2 opacity-0 transition-opacity focus-visible:opacity-100 group-hover/tile:opacity-100'

/** Arrows to the other photos and a line showing which one is up; nothing for a product with a single photo. */
export function TilePhotoControls({ name }: { name: string }) {
  const t = useT()
  const { preview, index, step } = React.useContext(TilePreviewContext)
  const count = preview?.photos.length ?? 0
  if (count < 2) return <span aria-hidden="true" className="block h-0.5" />
  return (
    <>
      {index > 0 ? (
        <Button type="button" variant="secondary" size="icon-sm" tabIndex={-1} aria-label={t('tile.previousPhoto', { name })} className={`${ARROW} left-3`} onClick={() => step(-1)}>
          <ChevronLeft aria-hidden="true" />
        </Button>
      ) : null}
      <Button type="button" variant="secondary" size="icon-sm" aria-label={t('tile.nextPhoto', { name })} className={`${ARROW} right-3`} onClick={() => step(1)}>
        <ChevronRight aria-hidden="true" />
      </Button>
      <span aria-hidden="true" className="block h-0.5 bg-border opacity-0 transition-opacity group-focus-within/tile:opacity-100 group-hover/tile:opacity-100">
        <span className="block h-full bg-foreground transition-transform duration-(--sf-motion-base)" style={{ width: `${100 / count}%`, transform: `translateX(${index * 100}%)` }} />
      </span>
      <VisuallyHidden aria-live="polite">{index > 0 ? t('tile.photoPosition', { current: index + 1, total: count }) : ''}</VisuallyHidden>
    </>
  )
}

/** The values of the product's first option, revealed with the hover; the row keeps its height so the grid never jumps. */
export function TileOptions() {
  const t = useT()
  const { preview } = React.useContext(TilePreviewContext)
  const option = preview?.option ?? null
  if (!option) return <span aria-hidden="true" className="hidden h-5 lg:block" />
  return (
    <ul aria-label={option.label} className="hidden h-5 min-w-0 items-center overflow-hidden text-sf-body-xs opacity-0 transition-opacity group-focus-within/tile:opacity-100 group-hover/tile:opacity-100 lg:flex">
      {option.values.map((entry) => (
        <li key={entry.label} className="shrink-0 border-l border-border px-2 first:border-l-0 first:pl-0">
          {entry.available ? entry.label : (
            <>
              <span className="text-text-disabled line-through">{entry.label}</span>
              <VisuallyHidden>, {t('tile.unavailable')}</VisuallyHidden>
            </>
          )}
        </li>
      ))}
    </ul>
  )
}
