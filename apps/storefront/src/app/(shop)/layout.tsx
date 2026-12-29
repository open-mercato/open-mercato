import type { ReactNode } from 'react'
import { PAGE_WIDTH } from '@/components/page-container'
import { SiteShell } from '@/components/site-shell'

export default function ShopLayout({ children }: { children: ReactNode }) {
  return <SiteShell><div className={PAGE_WIDTH}>{children}</div></SiteShell>
}
