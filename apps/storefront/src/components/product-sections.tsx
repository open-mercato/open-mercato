import type { SafetyInfo } from '@/lib/product-extras'
import type { StorefrontReview, StorefrontSafetyContact } from '@/lib/types'
import type { Translate } from '@/i18n'
import { Stars } from './product-rating'

export function ReviewList({ reviews, locale, t }: { reviews: StorefrontReview[]; locale: string; t: Translate }) {
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' })
  return (
    <ul className="flex flex-col">
      {reviews.map((review) => (
        <li key={review.id} className="flex flex-col gap-1.5 border-b border-border py-3 first:pt-0 last:border-b-0 last:pb-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Stars score={review.rating} label={t('product.rating', { value: review.rating })} className="size-3.5" />
            <span className="text-sf-body-sm text-foreground">{review.author}</span>
            <time dateTime={review.createdAt} className="text-sf-body-xs text-muted-foreground">{dates.format(new Date(review.createdAt))}</time>
          </div>
          <p>{review.body}</p>
        </li>
      ))}
    </ul>
  )
}

function ContactRows({ label, contact }: { label: string; contact: StorefrontSafetyContact }) {
  return (
    <div className="flex flex-col gap-0.5 border-b border-border py-2.5 first:pt-0 last:border-b-0 last:pb-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="flex flex-col text-foreground">
        <span>{contact.name}</span>
        <span>{contact.address}</span>
        <span>{contact.contact}</span>
      </dd>
    </div>
  )
}

/** Who made the product, who answers for it in the EU and what to watch out for. */
export function SafetyDetails({ safety, t }: { safety: SafetyInfo; t: Translate }) {
  return (
    <dl className="flex flex-col">
      {safety.manufacturer ? <ContactRows label={t('product.safety.manufacturer')} contact={safety.manufacturer} /> : null}
      {safety.responsiblePerson ? <ContactRows label={t('product.safety.responsible')} contact={safety.responsiblePerson} /> : null}
      {safety.warnings ? (
        <div className="flex flex-col gap-0.5 border-b border-border py-2.5 first:pt-0 last:border-b-0 last:pb-0">
          <dt className="text-muted-foreground">{t('product.safety.warnings')}</dt>
          <dd className="text-foreground">{safety.warnings}</dd>
        </div>
      ) : null}
    </dl>
  )
}
