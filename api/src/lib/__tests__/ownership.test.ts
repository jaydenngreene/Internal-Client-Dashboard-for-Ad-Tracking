import { describe, it, expect } from 'vitest'
import { RESOLVERS } from '../ownership'

// The whole point of RESOLVERS being an explicit, exhaustive table (not a
// pattern-matcher) is that requireOwnership() fails closed with a 500 for any
// route with no entry. This test doesn't re-verify the runtime behavior (that's
// covered by the live isolation testing done when auth was built), but it does
// guard the table's shape — a real regression here (someone accidentally
// deleting an entry, or adding one with a typo'd strategy value) would silently
// reopen a route to other users' data.
describe('ownership resolver table', () => {
  it('is non-empty', () => {
    expect(Object.keys(RESOLVERS).length).toBeGreaterThan(0)
  })

  it('every entry is a valid strategy: "client", "skip", or a function', () => {
    for (const [path, resolver] of Object.entries(RESOLVERS)) {
      const isValid = resolver === 'client' || resolver === 'skip' || typeof resolver === 'function'
      expect(isValid, `${path} has an invalid resolver strategy: ${String(resolver)}`).toBe(true)
    }
  })

  it('has bespoke (non-"client") resolvers for every route whose :id is NOT the client id', () => {
    // These are the routes identified during the auth audit as needing a lookup
    // through some other row (a tag, a call, a webhook subscription, a
    // remarketing candidate, a custom cost, an audience sync) to find the owning
    // client — if any of these regress to 'client', ownership would be checked
    // against the wrong id and either wrongly block or wrongly allow access.
    const bespokeRoutes = [
      '/webhook-subscriptions/:subId',
      '/custom-costs/:costId',
      '/audience-syncs/:syncId/run',
      '/calls/:id/qualified',
      '/calls/:id/qualification',
      '/remarketing/:id/approve',
      '/remarketing/:id/reject',
      '/remarketing/:id/dispatch',
      '/tags/:tagId',
    ]
    for (const route of bespokeRoutes) {
      expect(typeof RESOLVERS[route], `${route} should have a function resolver`).toBe('function')
    }
  })

  it('has a "skip" resolver for the two create/list-all routes with no single client id', () => {
    expect(RESOLVERS['/clients']).toBe('skip')
    expect(RESOLVERS['/reports/agency-overview']).toBe('skip')
  })
})

// 2026-12-23: two creative-testing routes shipped with no entry here and
// answered every dashboard call with a 500. Every route registered in the
// dashboard group must have a resolver.
describe('every dashboard route has an ownership resolver', () => {
  it('no route in the dashboard group is missing from RESOLVERS', { timeout: 60000 }, async () => {
    const fs = await import('fs')
    const path = await import('path')
    const { RESOLVERS } = await import('../ownership')
    const src = path.resolve(__dirname, '../..')
    const index = fs.readFileSync(path.join(src, 'index.ts'), 'utf8')
    const start = index.indexOf("instance.addHook('preHandler', requireOwnership)")
    expect(start).toBeGreaterThan(0)
    // The dashboard group ends at the first "  }" + ")" after its requireOwnership hook.
    const close = /\n {2}\}\r?\n\)/g
    close.lastIndex = start
    const end = close.exec(index)?.index ?? index.length
    const block = index.slice(start, end)
    const names = [...block.matchAll(/instance\.register\((\w+)\)/g)].map((m) => m[1])
    expect(names.length).toBeGreaterThan(5)
    const missing: string[] = []
    for (const name of names) {
      const imp = index.match(new RegExp(`import \\{[^}]*\\b${name}\\b[^}]*\\} from '(\\./routes/[^']+)'`))
      if (!imp) continue
      const file = path.join(src, `${imp[1]}.ts`)
      if (!fs.existsSync(file)) continue
      // Some route files add their own entries when imported.
      await import(file)
      const whole = fs.readFileSync(file, 'utf8')
      // Only the routes inside the plugin registered here (a file can hold several groups).
      const at = whole.search(new RegExp(`export (async )?(function|const) ${name}\\b`))
      if (at < 0) continue
      const next = whole.indexOf('\nexport ', at + 1)
      const code = whole.slice(at, next > 0 ? next : undefined)
      for (const m of code.matchAll(/app\.(?:get|post|put|patch|delete)(?:<[^>]*>)?\('([^']+)'/g)) {
        if (!(m[1] in RESOLVERS)) missing.push(`${m[1]} (${imp[1]})`)
      }
    }
    expect(missing).toEqual([])
  })
})
