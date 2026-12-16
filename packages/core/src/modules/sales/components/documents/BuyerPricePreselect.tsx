"use client";

import * as React from "react";
import { apiCall } from "@open-mercato/ui/backend/utils/apiCall";
import type { BuyerPrice } from "../../lib/buyerPrice";

type BuyerPricePreselectProps<Option> = {
  /** Query string of `GET /api/sales/buyer-price`; `null` while the buyer, product or quantity is incomplete. */
  query: string | null;
  scopeKey?: string;
  headers: Record<string, string>;
  loadOption: (price: BuyerPrice | null) => Promise<Option | null>;
  onResolved: (option: Option | null) => void;
};

/** Resolves the customer's price whenever `query` or scope changes; only the answer to the latest query is reported. */
export function BuyerPricePreselect<Option>(props: BuyerPricePreselectProps<Option>) {
  const { query, scopeKey } = props;
  const latestProps = React.useRef(props);
  React.useEffect(() => {
    latestProps.current = props;
  });
  React.useEffect(() => {
    if (!query) return;
    let isCurrent = true;
    const resolve = async () => {
      const response = await apiCall<{ price: BuyerPrice | null }>(
        `/api/sales/buyer-price?${query}`,
        { headers: latestProps.current.headers },
        { fallback: { price: null } },
      ).catch(() => null);
      if (!isCurrent) return;
      const price = response?.ok ? (response.result?.price ?? null) : null;
      const option = await latestProps.current.loadOption(price);
      if (isCurrent) latestProps.current.onResolved(option);
    };
    void resolve();
    return () => {
      isCurrent = false;
    };
  }, [query, scopeKey]);
  return null;
}
