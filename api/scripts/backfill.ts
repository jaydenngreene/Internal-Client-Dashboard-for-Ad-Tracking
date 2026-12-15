// Backfills for fix/data-time (2026-12-14). DRY RUN BY DEFAULT: nothing is
// written unless --write is passed, and in a dry run every DB connection is
// read-only. Tokens are read from Kado's DB and never printed.
//
//   npm run backfill --workspace api -- meta [--days 180] [--client <id>] [--write]
//   npm run backfill --workspace api -- decisions [--days 180] [--client <id>] [--write]
//   npm run backfill --workspace api -- klaviyo [--days 90] [--client <id>] [--write]
//   npm run backfill --workspace api -- net-sales [--days N] [--client <id>] [--write]
//   npm run backfill --workspace api -- net-sales --coverage   (read-only; target 0)
//   npm run backfill --workspace api -- fatigue [--client <id>] [--csv <dir>] [--write]
//   npm run backfill --workspace api -- costs [--days N] [--client <id>] [--write]
//
// meta:      Meta 7-day click + 1-day view re-pull (dry run: account totals, new vs stored).
// decisions: decision attribution (last paid click within 7 days) per purchase.
// klaviyo:   Klaviyo by ET day per campaign message, plus a one-campaign reconcile.
// net-sales: Shopify net sales per order (Admin GraphQL query only), all history
//            by default; non-Shopify and demo rows get processor_amount.
//            --coverage prints purchases still without net sales.
// fatigue:   Meta 7-day frequency, reach, link CTR per ad per day, as far back
//            as Meta allows (37 months, from the first month with delivery).
//            Dry run = GET-only Meta calls, nothing written; --csv saves files.
// costs:     Shopify order line items and actual Shopify Payments fees per
//            order (Admin GraphQL queries only). Default: 60 days without
//            read_all_orders, all history with it. Dry run prints counts and
//            the break-even it would compute today (fix/costs).
import { db } from '../src/db'
import { enforceReadOnly, parseBackfillArgs, redact } from '../src/lib/backfills/common'
import { backfillFatigue } from '../src/lib/backfills/fatigue'
import { backfillKlaviyoDaily } from '../src/lib/backfills/klaviyoDaily'
import { previewMetaRepull, runMetaRepull } from '../src/lib/backfills/metaAttribution'
import * as nets from '../src/lib/backfills/shopifyNetSales'
import { recomputeDecisionAttribution } from '../src/lib/decisionAttribution'
import { backfillShopifyCosts } from '../src/lib/backfills/shopifyCosts'
import { checkRevenueBasis } from '../src/lib/metrics/storeRevenue'

const { coverageReport } = nets

const DEFAULT_DAYS: Record<string, number> = { meta: 180, decisions: 180, klaviyo: 90, 'net-sales': 0, fatigue: 0, costs: 0 }

async function main(): Promise<number> {
  const [kind, ...rest] = process.argv.slice(2)
  if (!kind || !(kind in DEFAULT_DAYS)) {
    console.error(`Usage: backfill <${Object.keys(DEFAULT_DAYS).join('|')}> [--days N] [--client <id>] [--write]`)
    return 2
  }
  const args = parseBackfillArgs(rest, DEFAULT_DAYS[kind])
  if (!args.write) enforceReadOnly(db)
  console.log(`${kind}${args.coverage ? ' --coverage' : ''}: ${args.write ? 'WRITE' : 'dry run (nothing is written; pass --write to save)'}, ${args.days || 'all'} days${args.clientId ? `, client ${args.clientId}` : ''}`)

  if (kind === 'meta') {
    console.table(await previewMetaRepull(args.days, args.clientId))
    if (args.write) console.log(`re-pulled ${await runMetaRepull(args.days, args.clientId)} ad-day row(s)`)
  } else if (kind === 'decisions') {
    console.log(await recomputeDecisionAttribution({ days: args.days, dryRun: !args.write, clientId: args.clientId ?? undefined }))
  } else if (kind === 'fatigue') {
    const res = await backfillFatigue({ ...args, log: (m) => console.log(m) })
    console.table(res.map(({ csv, ...r }) => ({ ...r, csv: csv ? 'saved' : '' })))
    if (res.some((r) => r.error)) return 1
  } else if (kind === 'costs') {
    await checkRevenueBasis()
    const res = await backfillShopifyCosts(args)
    console.table(res.map((r) => ({ ...r, missingScopes: r.missingScopes.join(' '), adBreakEvenRange: r.adBreakEvenRange ? r.adBreakEvenRange.map((x) => x.toFixed(2)).join(' to ') : '' })))
    if (res.some((r) => r.error)) return 1
  } else if (kind === 'klaviyo') {
    for (const s of await backfillKlaviyoDaily(args)) console.log(JSON.stringify(s))
  } else {
    if (args.coverage) return printCoverage(await nets.netSalesCoverage(args.clientId))
    console.table(await nets.backfillShopifyNetSales(args))
    console.log(`non-Shopify / demo purchases ${args.write ? 'marked' : 'to mark'} processor_amount: ${await nets.markProcessorAmounts(args)}`)
    if (args.write) printCoverage(await nets.netSalesCoverage(args.clientId))
  }
  return 0
}

function printCoverage(c: Parameters<typeof coverageReport>[0]): number {
  const r = coverageReport(c)
  for (const l of r.lines) console.log(l)
  return r.exitCode
}

main()
  .then((code) => (process.exitCode = code))
  .catch((e) => {
    console.error(`backfill failed: ${redact((e as Error).message)}`)
    process.exitCode = 1
  })
  .finally(() => db.end())
