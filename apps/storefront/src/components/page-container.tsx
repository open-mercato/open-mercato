import type { ReactNode } from 'react'
import { clsx } from 'clsx'

/** Widest the page content gets. Colour bands (hero, footer) still run edge to edge; their content stops here too. */
export const PAGE_WIDTH = 'mx-auto w-full max-w-400'

/**
 * Page gutter. `content` also caps the width and centres the block: pages made of text and controls
 * (cart, account) read badly stretched across a wide screen, unlike photo grids, which run edge to edge.
 */
export function PageContainer({ width = 'full', className, children }: { width?: 'full' | 'content'; className?: string; children: ReactNode }) {
  return <div className={clsx('w-full px-sf-gutter-sm sm:px-sf-gutter-md', width === 'content' && 'mx-auto max-w-6xl', className)}>{children}</div>
}
