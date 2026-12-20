"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getProducts } from "@/lib/api";
import { useDateRangeState } from "@/lib/date-range";
import { costNote, sortProducts, sourceLabel, type ProductSortKey } from "@/lib/products";
import { ClientKicker } from "@/components/client-kicker";
import { SegmentedToggle } from "@/components/segmented-toggle";
import { StatTile } from "@/components/stat-tile";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatCurrency, formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";

// Products (2026-12-20): top sellers for the date range and the latest items
// sold, from Shopify order lines. Team-facing; no customer details.

const SORT_OPTIONS: { value: ProductSortKey; label: string }[] = [
  { value: "sales", label: "Sales" },
  { value: "units", label: "Units" },
  { value: "orders", label: "Orders" },
  { value: "profit", label: "Profit" },
];

export function ProductsClient({ clientId }: { clientId: string }) {
  const { range } = useDateRangeState("30d");
  const [sort, setSort] = useState<ProductSortKey>("sales");
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["products", clientId, range.from, range.to],
    queryFn: () => getProducts(clientId, range),
  });
  const top = useMemo(() => sortProducts(data?.top ?? [], sort), [data, sort]);

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <div>
        <ClientKicker clientId={clientId} />
        <h1 className="text-lg font-semibold">Products</h1>
        <p className="mt-0.5 text-xs text-muted-foreground">
          What sold in this date range and the latest items sold, from Shopify orders. Sales are after discounts; gift cards and refunded
          orders are left out.
        </p>
      </div>

      {isError && <p className="text-sm text-status-critical">{(error as Error).message}</p>}
      {isLoading && <Skeleton className="h-64 w-full" />}

      {data && !data.shopify && (
        <Card className="px-4 py-8">
          <CardContent className="px-0 text-center text-sm text-muted-foreground">
            No Shopify orders for this client yet. Products show here once Shopify orders come in.
          </CardContent>
        </Card>
      )}

      {data?.shopify && (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <StatTile label="Product sales" value={formatCurrency(data.totals.sales)} />
            <StatTile label="Orders" value={formatNumber(data.totals.orders)} />
            <StatTile label="Units sold" value={formatNumber(data.totals.units)} />
            <StatTile label="Products sold" value={formatNumber(data.totals.products)} />
          </div>

          <Card className="px-0">
            <CardHeader className="flex flex-col gap-2 px-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <CardTitle>Top sellers</CardTitle>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {data.totals.products > data.top.length
                    ? `Top ${data.top.length} of ${data.totals.products} products.`
                    : `${data.totals.products} product${data.totals.products === 1 ? "" : "s"}.`}{" "}
                  Profit here is sales minus product cost only (no ad spend, fees or shipping).
                </p>
              </div>
              <SegmentedToggle value={sort} onChange={setSort} options={SORT_OPTIONS} />
            </CardHeader>
            <CardContent className="overflow-x-auto px-0">
              {top.length === 0 ? (
                <p className="px-4 py-8 text-center text-sm text-muted-foreground">Nothing sold in this date range.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-10 pl-4">#</TableHead>
                      <TableHead>Product</TableHead>
                      <TableHead className="text-right">Units</TableHead>
                      <TableHead className="text-right">Orders</TableHead>
                      <TableHead className="text-right">Sales</TableHead>
                      <TableHead className="text-right">Share</TableHead>
                      <TableHead className="text-right">Product cost</TableHead>
                      <TableHead className="pr-4 text-right">Profit after cost</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {top.map((p, i) => {
                      const note = costNote(p.costBasis);
                      return (
                        <TableRow key={p.key}>
                          <TableCell className="pl-4 tabular-nums text-muted-foreground">{i + 1}</TableCell>
                          <TableCell className="max-w-72">
                            <p className="truncate font-medium" title={p.title}>{p.title}</p>
                            {note && <p className="text-xs text-muted-foreground">{note}</p>}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{formatNumber(p.units)}</TableCell>
                          <TableCell className="text-right tabular-nums">{formatNumber(p.orders)}</TableCell>
                          <TableCell className="text-right tabular-nums">{formatCurrency(p.sales)}</TableCell>
                          <TableCell className="text-right tabular-nums">{p.shareOfSales.toFixed(1)}%</TableCell>
                          <TableCell className="text-right tabular-nums">{p.productCost === null ? "-" : formatCurrency(p.productCost)}</TableCell>
                          <TableCell
                            className={cn(
                              "pr-4 text-right tabular-nums",
                              p.profitAfterCost !== null && p.profitAfterCost < 0 && "text-status-critical",
                            )}
                          >
                            {p.profitAfterCost === null ? "-" : formatCurrency(p.profitAfterCost)}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          <Card className="px-0">
            <CardHeader className="px-4">
              <CardTitle>Recent sales</CardTitle>
              <p className="mt-0.5 text-xs text-muted-foreground">
                The latest {data.recent.length} items sold, newest first, whatever the date range. &quot;From&quot; is the ad Kado traced the
                order to (last paid click within 7 days).
              </p>
            </CardHeader>
            <CardContent className="overflow-x-auto px-0">
              {data.recent.length === 0 ? (
                <p className="px-4 py-8 text-center text-sm text-muted-foreground">No sales yet.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-4">When</TableHead>
                      <TableHead>Product</TableHead>
                      <TableHead className="text-right">Qty</TableHead>
                      <TableHead className="text-right">Sales</TableHead>
                      <TableHead className="pr-4">From</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.recent.map((r, i) => (
                      <TableRow key={`${r.purchasedAt}-${i}`}>
                        <TableCell className="whitespace-nowrap pl-4 text-muted-foreground">{r.when}</TableCell>
                        <TableCell className="max-w-72">
                          <p className="truncate font-medium" title={r.title}>{r.title}</p>
                          {r.variantTitle && <p className="truncate text-xs text-muted-foreground">{r.variantTitle}</p>}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{formatNumber(r.quantity)}</TableCell>
                        <TableCell className="text-right tabular-nums">{formatCurrency(r.sales)}</TableCell>
                        <TableCell className="max-w-80 pr-4">
                          <p className={cn("truncate text-xs", !r.source && "text-muted-foreground")} title={sourceLabel(r.source)}>
                            {sourceLabel(r.source)}
                          </p>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
