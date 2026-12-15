import {
  Calculator,
  CloudSun,
  Eye,
  List,
  Pencil,
  Plus,
  Search,
  Send,
  ShieldCheck,
  Trash2,
  Wrench,
  type LucideIcon,
} from 'lucide-react'

/**
 * Splits a tool id into the module that provides it and the action:
 * `claims_demo.get_claim` and `catalog__get_product` → module + action.
 */
export function splitToolName(name: string): { module: string | null; action: string } {
  const separator = name.includes('__') ? '__' : name.includes('.') ? '.' : null
  if (!separator) return { module: null, action: name }
  const index = name.lastIndexOf(separator)
  const action = name.slice(index + separator.length)
  return action ? { module: name.slice(0, index), action } : { module: null, action: name }
}

const VERB_ICONS: Array<[RegExp, LucideIcon]> = [
  [/weather|forecast/, CloudSun],
  [/^(get|read|fetch|load|view|show|open|describe)\b/, Eye],
  [/^(list|browse|enumerate)\b/, List],
  [/^(find|search|lookup|query|match)\b/, Search],
  [/^(create|add|new|insert|register)\b/, Plus],
  [/^(update|set|edit|patch|change|assign)\b/, Pencil],
  [/^(delete|remove|archive|cancel)\b/, Trash2],
  [/^(send|email|notify|reply|post|publish)\b/, Send],
  [/^(check|validate|verify|assert)\b/, ShieldCheck],
  [/^(calc|calculate|compute|estimate|sum|count)\b/, Calculator],
]

/** An icon for a tool, picked from the verb its action starts with. */
export function toolIconFor(name: string): LucideIcon {
  const action = splitToolName(name).action.toLowerCase().replace(/[_-]+/g, ' ')
  for (const [pattern, icon] of VERB_ICONS) if (pattern.test(action)) return icon
  return Wrench
}
