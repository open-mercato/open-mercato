import { notFound } from 'next/navigation'

/** Sends every unmatched address to the not-found page inside the shop shell. */
export default function MissingPage() {
  notFound()
}
