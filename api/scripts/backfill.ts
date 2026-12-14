// Backfills for fix/data-time (2026-12-14). DRY RUN BY DEFAULT: nothing is
// written unless --write is passed, and in a dry run every DB connection is
// read-only. Tokens are read from Kado's DB and never printed.
//
//   npm run backfill --workspace api -- meta [--days 180] [--client <id>] [--write]
//   npm run backfill --workspace api -- decisions [--days 180] [--client <id>] [--write]
//   npm run backfill --workspace api -- klaviyo [--days 90] [--client <id>] [--write]
//   npm run backfill --workspace api -- net-sales [--days 400] [--client <id>] [--write]
//
// meta:      Meta 7-day click + 1-day view re-pull (dry run: account totals, new vs stored).
// decisions: decision attribution (last paid click within 7 days) per purchase.
// klaviyo:   Klaviyo by ET day per campaign message, plus a one-campaign reconcile.
// net-sales: Shopify net sales per order (Admin GraphQL query only).
import { db } from '../src/db'
import { enforceReadOnly, parseBackfillArgs, redact } from '../src/lib/backfills/common'

const DEFAULT_DAYS: Record<string, number> = { meta: 180, decisions: 180, klaviyo: 90, 'net-sales': 400 }

async function main(): Promise<number> {
  const [kind, ...rest] = process.argv.slice(2)
  if (!kind || !(kind in DEFAULT_DAYS)) {
    console.error(`Usage: backfill <${Object.keys(DEFAULT_DAYS).join('|')}> [--days N] [--client <id>] [--write]`)
    return 2
  }
  const args = parseBackfillArgs(rest, DEFAULT_DAYS[kind])
  if (!args.write) enforceReadOnly(db)
  console.log(`${kind}: ${args.write ? 'WRITE' : 'dry run (nothing is written; pass --write to save)'}, ${args.days} days${args.clientId ? `, client ${args.clientId}` : ''}`)

  if (kind === 'meta') {
    const { previewMetaRepull, runMetaRepull } = await import('../src/lib/backfills/metaAttribution')
    console.table(await previewMetaRepull(args.days, args.clientId))
    if (args.write) console.log(`re-pulled ${await runMetaRepull(args.days, args.clientId)} ad-day row(s)`)
  } else if (kind === 'decisions') {
    const { recomputeDecisionAttribution } = await import('../src/lib/decisionAttribution')
    console.log(await recomputeDecisionAttribution({ days: args.days, dryRun: !args.write, clientId: args.clientId ?? undefined }))
  } else if (kind === 'klaviyo') {
    const { backfillKlaviyoDaily } = await import('../src/lib/backfills/klaviyoDaily')
    for (const s of await backfillKlaviyoDaily(args)) console.log(JSON.stringify(s))
  } else {
    const { backfillShopifyNetSales } = await import('../src/lib/backfills/shopifyNetSales')
    console.table(await backfillShopifyNetSales(args))
  }
  return 0
}

main()
  .then((code) => (process.exitCode = code))
  .catch((e) => {
    console.error(`backfill failed: ${redact((e as Error).message)}`)
    process.exitCode = 1
  })
  .finally(() => db.end())
