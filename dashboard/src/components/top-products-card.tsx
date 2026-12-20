"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { getProducts } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { formatCurrency, formatNumber } from "@/lib/format";

// Overview's Top products (2026-12-20): the 5 best sellers in Overview's date
// range, linking to the full Products page. Hidden for clients with no Shopify
// orders. Shares the Products page's query, so one load serves both.

export const TOP_PRODUCTS_ON_OVERVIEW = 5;

export function TopProductsCard({ clientId, range }: { clientId: string; range: { from: string; to: string } }) {
  const { data, isLoading } = useQuery({
    queryKey: ["products", clientId, range.from, range.to],
    queryFn: () => getProducts(clientId, range),
  });

  if (isLoading) return <Skeleton className="h-48 w-full" />;
  if (!data?.shopify) return null;
  const top = data.top.slice(0, TOP_PRODUCTS_ON_OVERVIEW);

  return (
    <Card className="px-0">
      <CardHeader className="flex flex-row items-center justify-between px-4">
        <CardTitle className="text-sm">Top products</CardTitle>
        <Link href={`/clients/${clientId}/products`} className="text-xs font-medium text-primary hover:underline">
          View all
        </Link>
      </CardHeader>
      <CardContent className="px-4">
        {top.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Nothing sold in this date range.</p>
        ) : (
          <ol className="flex flex-col">
            {top.map((p, i) => (
              <li key={p.key} className="flex items-center gap-3 border-b border-border py-2 last:border-b-0">
                <span className="w-4 shrink-0 text-xs tabular-nums text-muted-foreground">{i + 1}</span>
                <span className="min-w-0 flex-1 truncate text-sm font-medium" title={p.title}>{p.title}</span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {formatNumber(p.units)} sold · {p.shareOfSales.toFixed(1)}%
                </span>
                <span className="w-24 shrink-0 text-right text-sm tabular-nums">{formatCurrency(p.sales)}</span>
              </li>
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}
