"use client"

import * as React from 'react'
import { cn } from '@open-mercato/shared/lib/utils'

type AiOrbProps = {
  className?: string
}

/**
 * Glassy orb in the Open Mercato brand gradient (lime, yellow, violet) that marks AI entry points. Colour blobs
 * drift and turn inside the sphere like liquid, the body floats and the coloured halo breathes. Colours
 * come from the brand tokens; all motion stops under `prefers-reduced-motion`.
 */
export function AiOrb({ className }: AiOrbProps) {
  const id = React.useId().replace(/:/g, '')
  const halo = `${id}-halo`
  const base = `${id}-base`
  const shade = `${id}-shade`
  const shine = `${id}-shine`
  const clip = `${id}-clip`
  const blur = `${id}-blur`
  const soft = `${id}-soft`
  return (
    <svg viewBox="0 0 120 120" className={cn('size-32 overflow-visible', className)} aria-hidden="true" focusable="false">
      <defs>
        <radialGradient id={halo} cx="50%" cy="50%" r="50%">
          <stop offset="0%" style={{ stopColor: 'var(--brand-violet)', stopOpacity: 0.55 }} />
          <stop offset="55%" style={{ stopColor: 'var(--brand-lime)', stopOpacity: 0.25 }} />
          <stop offset="100%" style={{ stopColor: 'var(--brand-yellow)', stopOpacity: 0 }} />
        </radialGradient>
        <linearGradient id={base} x1="15%" y1="10%" x2="85%" y2="95%">
          <stop offset="0%" style={{ stopColor: 'var(--brand-lime)' }} />
          <stop offset="50%" style={{ stopColor: 'var(--brand-yellow)' }} />
          <stop offset="100%" style={{ stopColor: 'var(--brand-violet)' }} />
        </linearGradient>
        <radialGradient id={shade} cx="35%" cy="28%" r="78%">
          <stop offset="55%" style={{ stopColor: 'var(--chart-violet)', stopOpacity: 0 }} />
          <stop offset="100%" style={{ stopColor: 'var(--chart-violet)', stopOpacity: 0.45 }} />
        </radialGradient>
        <radialGradient id={shine} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="white" stopOpacity={0.95} />
          <stop offset="100%" stopColor="white" stopOpacity={0} />
        </radialGradient>
        <clipPath id={clip}>
          <circle cx="60" cy="60" r="36" />
        </clipPath>
        <filter id={blur} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="7" />
        </filter>
        <filter id={soft} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="10" />
        </filter>
      </defs>
      <circle cx="60" cy="62" r="58" fill={`url(#${halo})`} filter={`url(#${soft})`} className="origin-center animate-orb-breathe motion-reduce:animate-none" />
      <g className="animate-orb-float motion-reduce:animate-none">
        <g clipPath={`url(#${clip})`}>
          <rect x="20" y="20" width="80" height="80" fill={`url(#${base})`} />
          <g className="origin-center animate-orb-swirl motion-reduce:animate-none">
            <circle cx="40" cy="44" r="20" style={{ fill: 'var(--brand-lime)' }} filter={`url(#${blur})`} />
            <circle cx="82" cy="78" r="22" style={{ fill: 'var(--brand-violet)' }} filter={`url(#${blur})`} />
            <circle cx="76" cy="38" r="14" style={{ fill: 'var(--brand-yellow)' }} filter={`url(#${blur})`} />
          </g>
          <g className="origin-center animate-orb-swirl-reverse motion-reduce:animate-none">
            <circle cx="44" cy="84" r="18" style={{ fill: 'var(--brand-violet)' }} opacity={0.85} filter={`url(#${blur})`} />
            <circle cx="62" cy="58" r="12" style={{ fill: 'var(--brand-yellow)' }} opacity={0.7} filter={`url(#${blur})`} />
          </g>
          <circle cx="60" cy="60" r="36" fill={`url(#${shade})`} />
        </g>
        <ellipse cx="48" cy="41" rx="14" ry="8" fill={`url(#${shine})`} transform="rotate(-32 48 41)" />
        <ellipse cx="74" cy="86" rx="9" ry="3" fill={`url(#${shine})`} opacity={0.35} transform="rotate(-25 74 86)" />
        <circle cx="60" cy="60" r="35.5" fill="none" stroke="white" strokeOpacity={0.5} strokeWidth={1} />
      </g>
    </svg>
  )
}
