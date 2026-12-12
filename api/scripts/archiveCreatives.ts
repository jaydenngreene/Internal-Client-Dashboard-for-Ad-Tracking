// Archive every Meta creative a client ran (plus Kado creative-testing images
// that never went to Meta) to Jayden's SSD. See docs/archive-creatives.md.
//
//   npm run archive-creatives --workspace api -- "<client name or id>" [--since YYYY-MM-DD] [--out E:\Clients]
//   npm run archive-creatives --workspace api -- --all
//   node -r <pooler env file> -r tsx/cjs api/scripts/archiveCreatives.ts oko
//
// DATABASE_URL comes from the environment (an env file preloaded with -r) or the
// repo's .env (src/db loads it). Tokens are read from Kado's DB and never printed.
import { db } from '../src/db'
import { DEFAULT_OUT, parseArgs, Query, runArchive } from './archiveCreatives/core'

const USAGE = `Usage: archive-creatives <client name or id | --all> [--since YYYY-MM-DD] [--out ${DEFAULT_OUT}]`

async function main(): Promise<number> {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}`)
    return 2
  }
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set (preload the pooler env file with node -r, or add it to .env).')
    return 2
  }
  const query: Query = (sql, params) => db.query(sql, params as unknown[]) as any
  const results = await runArchive(args, query)
  const total = results.reduce(
    (t, s) => ({ files: t.files + s.downloaded + s.kadoDownloaded, skipped: t.skipped + s.skipped + s.kadoSkipped, failed: t.failed + s.failed + s.kadoFailed, noSource: t.noSource + s.videosWithoutSource }),
    { files: 0, skipped: 0, failed: 0, noSource: 0 }
  )
  console.log(`\nDone: ${results.length} client(s), ${total.files} new files, ${total.skipped} already saved, ${total.failed} failed, ${total.noSource} videos to grab from Ads Manager.`)
  return total.failed ? 1 : 0
}

main()
  .then((code) => (process.exitCode = code))
  .catch((e) => {
    console.error(`archive-creatives failed: ${(e as Error).message}`.replace(/access_token=[^&\s]+/gi, 'access_token=***'))
    process.exitCode = 1
  })
  .finally(() => db.end().catch(() => {}))
