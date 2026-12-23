import { Star } from 'lucide-react'
import { starFills } from '@/lib/product-extras'

/** Five stars for a score; the score itself is the accessible name. */
export function Stars({ score, label, className = 'size-4' }: { score: number; label: string; className?: string }) {
  return (
    <span role="img" aria-label={label} className="flex shrink-0 items-center gap-0.5">
      {starFills(score).map((fill, index) => (
        <span key={index} className={`relative block ${className}`}>
          <Star aria-hidden="true" className="size-full text-border" />
          {fill === 'empty' ? null : (
            <span className={`absolute inset-y-0 left-0 overflow-hidden ${fill === 'half' ? 'w-1/2' : 'w-full'}`}>
              <Star aria-hidden="true" className={`${className} fill-current text-foreground`} />
            </span>
          )}
        </span>
      ))}
    </span>
  )
}
