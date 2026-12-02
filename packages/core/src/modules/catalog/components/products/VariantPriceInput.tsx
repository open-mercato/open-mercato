"use client";

import * as React from "react";
import { Input } from "@open-mercato/ui/primitives/input";

type VariantPriceInputProps = {
  amount: string;
  onAmountChange: (amount: string) => void;
};

export function VariantPriceInput({ amount, onAmountChange }: VariantPriceInputProps) {
  const inputRef = React.useRef<HTMLInputElement>(null);
  const committedAmountRef = React.useRef(amount);
  const draftAmountRef = React.useRef(amount);

  React.useLayoutEffect(() => {
    const previousAmount = committedAmountRef.current;
    committedAmountRef.current = amount;
    const input = inputRef.current;
    if (!input) return;

    const isFocused = input.ownerDocument.activeElement === input;
    const hasPendingEdit = draftAmountRef.current !== previousAmount;
    if (isFocused && hasPendingEdit && amount !== draftAmountRef.current) return;

    if (input.value !== amount) input.value = amount;
    draftAmountRef.current = amount;
  }, [amount]);

  return (
    <Input
      ref={inputRef}
      type="text"
      inputMode="decimal"
      defaultValue={amount}
      onChange={(event) => {
        const input = event.currentTarget;
        const nextAmount = input.value;
        if (nextAmount.trim().startsWith("-")) {
          input.value = draftAmountRef.current;
          return;
        }
        draftAmountRef.current = nextAmount;
        onAmountChange(nextAmount);
      }}
      placeholder="0.00"
    />
  );
}
