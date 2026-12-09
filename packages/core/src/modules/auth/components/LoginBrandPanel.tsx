"use client"
import * as React from 'react'
import { ArrowUp, Check, MessageSquare, Package, ShieldCheck, ShoppingCart, Tag, Users, Warehouse } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

type Translate = (key: string, fallback: string, params?: Record<string, string | number>) => string

type ModuleRow = { id: string; icon: LucideIcon; labelKey: string; fallback: string }
type Scenario = { id: string; promptKey: string; fallback: string; modules: ModuleRow[] }

const SCENARIOS: Scenario[] = [
  {
    id: 'crm',
    promptKey: 'auth.login.brandPanel.prompts.crm',
    fallback: 'A CRM for my sales team',
    modules: [
      { id: 'customers', icon: Users, labelKey: 'customers.nav.group', fallback: 'Customers' },
      { id: 'sales', icon: ShoppingCart, labelKey: 'sales.nav.group', fallback: 'Sales' },
      { id: 'messages', icon: MessageSquare, labelKey: 'messages.nav.group', fallback: 'Messages' },
    ],
  },
  {
    id: 'store',
    promptKey: 'auth.login.brandPanel.prompts.store',
    fallback: 'A B2B store with a product catalog',
    modules: [
      { id: 'catalog', icon: Package, labelKey: 'catalog.nav.group', fallback: 'Catalog' },
      { id: 'sales', icon: ShoppingCart, labelKey: 'sales.nav.group', fallback: 'Sales' },
      { id: 'promotions', icon: Tag, labelKey: 'promotions.nav.group', fallback: 'Promotions' },
    ],
  },
  {
    id: 'warehouse',
    promptKey: 'auth.login.brandPanel.prompts.warehouse',
    fallback: 'A warehouse with warranty claims',
    modules: [
      { id: 'wms', icon: Warehouse, labelKey: 'wms.nav.group', fallback: 'WMS' },
      { id: 'warranty_claims', icon: ShieldCheck, labelKey: 'warranty_claims.nav.group', fallback: 'Warranty claims' },
      { id: 'catalog', icon: Package, labelKey: 'catalog.nav.group', fallback: 'Catalog' },
    ],
  },
]

const TYPE_DELAY_MS = 55
const MODULE_DELAY_MS = 450
const HOLD_DELAY_MS = 2600

function BuildDemo({ translate }: { translate: Translate }) {
  const [scenarioIndex, setScenarioIndex] = React.useState(0)
  const [typedCount, setTypedCount] = React.useState(0)
  const [shownCount, setShownCount] = React.useState(0)
  const scenario = SCENARIOS[scenarioIndex]
  const characters = React.useMemo(
    () => Array.from(translate(scenario.promptKey, scenario.fallback)),
    [scenario, translate],
  )
  const moduleCount = scenario.modules.length

  React.useEffect(() => {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reducedMotion) {
      const timer = window.setTimeout(() => {
        setTypedCount(characters.length)
        setShownCount(moduleCount)
      }, 0)
      return () => window.clearTimeout(timer)
    }
    if (typedCount < characters.length) {
      const timer = window.setTimeout(() => setTypedCount((count) => count + 1), TYPE_DELAY_MS)
      return () => window.clearTimeout(timer)
    }
    if (shownCount < moduleCount) {
      const timer = window.setTimeout(() => setShownCount((count) => count + 1), MODULE_DELAY_MS)
      return () => window.clearTimeout(timer)
    }
    const timer = window.setTimeout(() => {
      setTypedCount(0)
      setShownCount(0)
      setScenarioIndex((index) => (index + 1) % SCENARIOS.length)
    }, HOLD_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [characters.length, moduleCount, shownCount, typedCount])

  const typing = typedCount < characters.length

  return (
    <div className="grid gap-2" aria-hidden="true">
      <div className="flex h-12 items-center gap-3 rounded-lg border border-border bg-background pl-4 pr-2">
        <span className="flex min-w-0 flex-1 items-center text-sm">
          <span className="truncate">{characters.slice(0, typedCount).join('')}</span>
          <span className={`ml-px h-4 w-px shrink-0 bg-foreground ${typing ? '' : 'animate-pulse'}`} />
        </span>
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-brand-lime text-brand-lime-foreground">
          <ArrowUp className="size-4" />
        </span>
      </div>
      <ul className="grid gap-2">
        {scenario.modules.map((module, index) => (
          <li
            key={`${scenario.id}-${module.id}`}
            className={`flex items-center gap-3 rounded-lg border border-border bg-background p-2 transition duration-300 motion-reduce:transition-none ${index < shownCount ? 'opacity-100' : 'translate-y-1 opacity-0'}`}
          >
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
              <module.icon className="size-4" />
            </span>
            <span className="min-w-0 flex-1 truncate text-sm font-medium">{translate(module.labelKey, module.fallback)}</span>
            <Check className="size-4 shrink-0 text-brand-lime" />
          </li>
        ))}
      </ul>
    </div>
  )
}

export function LoginBrandPanel({ translate }: { translate: Translate }) {
  return (
    <aside className="dark relative hidden items-center justify-center overflow-hidden rounded-xl bg-card p-12 text-foreground lg:flex">
      <div className="absolute -bottom-1/4 -left-1/4 h-3/5 w-3/4 rounded-full bg-brand-lime blur-3xl" aria-hidden="true" />
      <div className="absolute -right-1/3 -bottom-1/4 h-full w-3/4 rotate-12 rounded-full bg-brand-violet blur-3xl" aria-hidden="true" />
      <div className="absolute -bottom-1/3 left-1/4 h-1/2 w-3/5 -rotate-12 rounded-full bg-brand-yellow blur-3xl" aria-hidden="true" />
      <div className="absolute -left-1/3 top-1/4 h-2/5 w-full -rotate-12 rounded-full bg-card blur-3xl" aria-hidden="true" />
      <div className="absolute -right-1/4 bottom-1/4 h-1/4 w-1/2 rotate-45 rounded-full bg-brand-lime opacity-70 blur-3xl" aria-hidden="true" />
      <div className="relative grid w-full max-w-sm gap-8">
        <h2 className="text-balance text-center text-3xl font-medium tracking-tight xl:text-4xl">
          {translate('auth.login.brandPanel.titleLead', 'Build the app your team')}{' '}
          <em className="font-serif">{translate('auth.login.brandPanel.titleAccent', 'needs.')}</em>
        </h2>
        <BuildDemo translate={translate} />
      </div>
    </aside>
  )
}
