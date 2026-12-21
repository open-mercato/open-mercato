"use client";

import * as React from "react";
import { Input } from "@open-mercato/ui/primitives/input";

type VariantPriceInputProps = {
  amount: string;
  onAmountChange: (amount: string) => void;
};

export function VariantPriceInput({ amount, onAmountChange }: VariantPriceInputProps) {
  const inputRef = React.useRef<HTMLInputElement>(null);
  const draftAmountRef = React.useRef(amount);
  const editedWhileFocusedRef = React.useRef(false);

  React.useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;

    const isFocused = input.ownerDocument.activeElement === input;
    if (isFocused && editedWhileFocusedRef.current) return;

    if (input.value !== amount) input.value = amount;
    draftAmountRef.current = amount;
  }, [amount]);

  return (
    <Input
      ref={inputRef}
      className="min-w-0 flex-1"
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
        editedWhileFocusedRef.current = true;
        onAmountChange(nextAmount);
      }}
      onBlur={() => { editedWhileFocusedRef.current = false; }}
      placeholder="0.00"
    />
  );
}
