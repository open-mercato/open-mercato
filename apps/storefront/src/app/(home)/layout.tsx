import type { ReactNode } from 'react'
import { SiteShell } from '@/components/site-shell'
import { loadHome } from '@/lib/home'

export default async function HomeLayout({ children }: { children: ReactNode }) {
  const home = await loadHome()
  return <SiteShell headerTone={home.hero ? 'overlay' : 'plain'}>{children}</SiteShell>
}
