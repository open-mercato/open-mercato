"use client"

import * as React from 'react'

/** A properties-panel group: a small heading above compact label and control rows. */
export function PropertyGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3 rounded-xl bg-muted/40 p-4">
      <h3 className="text-sm text-foreground">{title}</h3>
      {children}
    </section>
  )
}

export function PropertyRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
      <span className="w-20 shrink-0 text-sm text-muted-foreground">{label}</span>
      <div className="min-w-0">{children}</div>
    </div>
  )
}
