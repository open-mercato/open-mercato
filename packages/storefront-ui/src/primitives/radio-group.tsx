'use client'

import * as React from 'react'
import * as RadioPrimitive from '@radix-ui/react-radio-group'
import { cn } from '../lib/cn'

type Variant = 'dot' | 'chip' | 'card'

type GroupContextValue = { variant: Variant; value: string | undefined; disabled: boolean }

const GroupContext = React.createContext<GroupContextValue>({ variant: 'dot', value: undefined, disabled: false })

export type RadioGroupProps = React.ComponentPropsWithoutRef<typeof RadioPrimitive.Root> & {
  variant?: Variant
}

const RadioGroupRoot = React.forwardRef<React.ElementRef<typeof RadioPrimitive.Root>, RadioGroupProps>(function RadioGroup(
  { variant = 'dot', className, value: valueProp, defaultValue, onValueChange, ...props },
  ref,
) {
  const [uncontrolled, setUncontrolled] = React.useState(defaultValue)
  const value = valueProp ?? uncontrolled
  const disabled = Boolean(props.disabled)
  const context = React.useMemo(() => ({ variant, value, disabled }), [variant, value, disabled])
  return (
    <GroupContext.Provider value={context}>
      <RadioPrimitive.Root
        ref={ref}
        data-slot="radio-group"
        data-variant={variant}
        value={valueProp}
        defaultValue={defaultValue}
        onValueChange={(next) => {
          if (valueProp === undefined) setUncontrolled(next)
          onValueChange?.(next)
        }}
        className={cn(variant === 'chip' ? 'flex flex-wrap gap-2' : 'flex flex-col gap-2.5', className)}
        {...props}
      />
    </GroupContext.Provider>
  )
})

export type RadioGroupItemProps = Omit<React.ComponentPropsWithoutRef<typeof RadioPrimitive.Item>, 'children'> & {
  label: React.ReactNode
  description?: React.ReactNode
  /** Small badge or tag rendered next to the label (card and dot variants). */
  badge?: React.ReactNode
  /** Right-aligned slot: a price, a logo, a delivery date (card variant). */
  trailing?: React.ReactNode
  /**
   * Out of stock: struck through and focusable. `true` announces as disabled and never selects.
   * `'selectable'` can still be chosen, for a choice that leads somewhere (a back-in-stock sign-up);
   * it is not announced as disabled, so pass a `description` that says it is out of stock.
   */
  unavailable?: boolean | 'selectable'
  /** Card variant: content rendered under the radio, outside it, only while the item is selected (payment form, pickup picker). */
  children?: React.ReactNode
}

const RadioGroupItem = React.forwardRef<React.ElementRef<typeof RadioPrimitive.Item>, RadioGroupItemProps>(function RadioGroupItem(
  { label, description, badge, trailing, unavailable, children, className, onClick, onKeyDown, ...props },
  ref,
) {
  const group = React.useContext(GroupContext)
  const variant = group.variant
  const generated = React.useId()
  const descriptionId = description ? `${generated}-description` : undefined
  const blocked = unavailable === true
  const block = (event: React.SyntheticEvent) => {
    if (blocked) event.preventDefault()
  }
  const shared = {
    ref,
    'aria-disabled': blocked || undefined,
    'data-unavailable': blocked ? '' : undefined,
    'data-out-of-stock': unavailable === 'selectable' ? '' : undefined,
    'aria-describedby': descriptionId,
    onClick: (event: React.MouseEvent<HTMLButtonElement>) => { block(event); onClick?.(event) },
    onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => { if (blocked && (event.key === ' ' || event.key === 'Enter')) event.preventDefault(); onKeyDown?.(event) },
    ...props,
  }

  if (variant === 'chip') {
    return (
      <>
        <RadioPrimitive.Item
          data-slot="radio-chip"
          className={cn(
            'inline-flex h-sf-md shrink-0 cursor-pointer select-none items-center gap-2 rounded-sf-chip border border-border bg-background px-4 text-sf-body-sm text-foreground sf-label-case',
            'outline-none transition-colors hover:border-muted-foreground focus-visible:shadow-focus',
            'data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground',
            'data-[unavailable]:cursor-not-allowed data-[unavailable]:border-transparent data-[unavailable]:bg-muted data-[unavailable]:text-muted-foreground data-[unavailable]:line-through',
            'data-[out-of-stock]:line-through data-[out-of-stock]:data-[state=unchecked]:text-muted-foreground',
            'disabled:cursor-not-allowed disabled:border-border-disabled disabled:bg-bg-disabled disabled:text-text-disabled',
            className,
          )}
          {...shared}
        >
          {label}
          {trailing ? <span className="text-sf-body-xs font-normal opacity-80">{trailing}</span> : null}
        </RadioPrimitive.Item>
        {description ? <span id={descriptionId} className="sr-only">{description}</span> : null}
      </>
    )
  }

  const dot = (
    <span
      aria-hidden="true"
      className="relative mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border border-input bg-background transition-colors group-hover:border-muted-foreground group-data-[state=checked]:border-primary group-data-[unavailable]:border-border-disabled group-data-[unavailable]:bg-bg-disabled group-disabled:border-border-disabled group-disabled:bg-bg-disabled"
    >
      <RadioPrimitive.Indicator className="size-2.5 rounded-full bg-primary" />
    </span>
  )

  const text = (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="flex flex-wrap items-center gap-2 text-sf-body-sm text-foreground group-data-[unavailable]:text-muted-foreground group-data-[unavailable]:line-through group-data-[out-of-stock]:text-muted-foreground group-data-[out-of-stock]:line-through">
        {label}
        {badge}
      </span>
      {description ? <span id={descriptionId} className="text-sf-body-xs text-muted-foreground">{description}</span> : null}
    </span>
  )

  if (variant === 'card') {
    const checked = group.value !== undefined && group.value === props.value
    return (
      <div
        data-slot="radio-card"
        data-state={checked ? 'checked' : 'unchecked'}
        data-unavailable={blocked ? '' : undefined}
        data-disabled={props.disabled || group.disabled ? '' : undefined}
        className={cn(
          'flex w-full flex-col rounded-sf-field border border-border bg-background transition-colors hover:border-muted-foreground',
          'data-[state=checked]:border-foreground data-[state=checked]:ring-1 data-[state=checked]:ring-inset data-[state=checked]:ring-foreground',
          'data-[unavailable]:bg-muted',
          'data-[disabled]:border-border-disabled data-[disabled]:bg-bg-disabled',
          className,
        )}
      >
        <RadioPrimitive.Item
          data-slot="radio-card-trigger"
          className="group flex w-full cursor-pointer items-start gap-3 rounded-sf-field p-4 text-left outline-none focus-visible:shadow-focus data-[unavailable]:cursor-not-allowed disabled:cursor-not-allowed"
          {...shared}
        >
          {dot}
          {text}
          {trailing ? <span className="shrink-0 text-sf-body-sm text-foreground">{trailing}</span> : null}
        </RadioPrimitive.Item>
        {checked && children ? <div data-slot="radio-card-content" className="border-t border-border p-4 text-left">{children}</div> : null}
      </div>
    )
  }

  return (
    <RadioPrimitive.Item
      data-slot="radio"
      className={cn('group flex cursor-pointer items-start gap-3 text-left outline-none focus-visible:[&>span:first-child]:shadow-focus data-[unavailable]:cursor-not-allowed disabled:cursor-not-allowed', className)}
      {...shared}
    >
      {dot}
      {text}
      {trailing ? <span className="shrink-0 text-sf-body-sm text-foreground">{trailing}</span> : null}
    </RadioPrimitive.Item>
  )
})

export const RadioGroup = Object.assign(RadioGroupRoot, { Item: RadioGroupItem })
