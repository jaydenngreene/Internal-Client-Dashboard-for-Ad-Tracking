// Client rules for the AI team, read from the gcg-agents repo (the same
// clients/<slug>/rules.md the overnight agents follow), so there is one copy.
// Needs GCG_AGENTS_GITHUB_TOKEN: a GitHub fine-grained token with read-only
// "Contents" access to jaydenngreene/gcg-agents. Cached for an hour.

const REPO = process.env.GCG_AGENTS_REPO?.trim() || 'jaydenngreene/gcg-agents'
const TTL_MS = 60 * 60 * 1000

export const NO_RULES_TOKEN =
  "Client rules aren't connected (GCG_AGENTS_GITHUB_TOKEN isn't set in Kado). Tell Jayden, and don't write customer-facing copy for this client until they are."

interface Cache<T> {
  at: number
  value: T
}
let slugCache: Cache<Map<string, string>> | null = null
const rulesCache = new Map<string, Cache<string>>()

async function gh(path: string, raw: boolean): Promise<Response> {
  return fetch(`https://api.github.com/repos/${REPO}/contents/${path}`, {
    headers: {
      Authorization: `Bearer ${process.env.GCG_AGENTS_GITHUB_TOKEN}`,
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  })
}

/** Pure: Kado client id -> repo folder, from each folder's client.json. */
export function slugMap(entries: Array<{ slug: string; json: unknown }>): Map<string, string> {
  const m = new Map<string, string>()
  for (const e of entries) {
    const id = (e.json as { kado_client_id?: unknown } | null)?.kado_client_id
    if (typeof id === 'string' && id) m.set(id, e.slug)
  }
  return m
}

async function slugs(): Promise<Map<string, string>> {
  if (slugCache && Date.now() - slugCache.at < TTL_MS) return slugCache.value
  const res = await gh('clients', false)
  if (!res.ok) throw new Error(`GitHub said ${res.status} listing client folders`)
  const dirs = ((await res.json()) as Array<{ name: string; type: string }>).filter((d) => d.type === 'dir' && !d.name.startsWith('_'))
  const entries = await Promise.all(
    dirs.map(async (d) => {
      const r = await gh(`clients/${d.name}/client.json`, true)
      return { slug: d.name, json: r.ok ? await r.json().catch(() => null) : null }
    })
  )
  slugCache = { at: Date.now(), value: slugMap(entries) }
  return slugCache.value
}

/** The client's folder name in gcg-agents (and gcg-clients), or null if it can't be read. */
export async function clientSlug(clientId: string): Promise<string | null> {
  if (!process.env.GCG_AGENTS_GITHUB_TOKEN?.trim()) return null
  try {
    return (await slugs()).get(clientId) ?? null
  } catch {
    return null
  }
}

export async function getClientRules(clientId: string): Promise<string> {
  if (!process.env.GCG_AGENTS_GITHUB_TOKEN?.trim()) return NO_RULES_TOKEN
  const hit = rulesCache.get(clientId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  const slug = (await slugs()).get(clientId)
  if (!slug) return 'This client has no rules file in gcg-agents yet. Ask Jayden before writing customer-facing copy.'
  const [json, rules] = await Promise.all([gh(`clients/${slug}/client.json`, true), gh(`clients/${slug}/rules.md`, true)])
  if (!rules.ok) throw new Error(`GitHub said ${rules.status} reading ${slug}/rules.md`)
  const notes = json.ok ? ((await json.json().catch(() => null)) as { notes?: string } | null)?.notes : null
  const text = `${notes ? `Note: ${notes}\n\n` : ''}${await rules.text()}`
  rulesCache.set(clientId, { at: Date.now(), value: text })
  return text
}

// Playbooks live in gcg-agents playbooks/<name>.md (one copy, shared with the
// overnight agents). Sections are "## N. Title" headings.
const playbookCache = new Map<string, Cache<string>>()
export const PLAYBOOKS = ['klaviyo'] as const

/** Pure: the table of contents, or one numbered section, of a playbook. */
export function playbookPart(text: string, section?: number, part?: string): string {
  const heads = [...text.matchAll(/^## (\d+)\. (.+)$/gm)]
  if (section === undefined) {
    const intro = text.slice(0, heads[0]?.index ?? text.length).trim()
    const toc = heads
      .map((h, i) => {
        const body = text.slice(h.index, heads[i + 1]?.index ?? text.length)
        const subs = [...body.matchAll(/^### (.+)$/gm)].map((m) => `   - ${m[1].trim()}`)
        return [`${h[1]}. ${h[2]}`, ...subs].join('\n')
      })
      .join('\n')
    return `${intro}\n\nSections (ask for a section by number, or one part of it by section and part name):\n${toc}`
  }
  const i = heads.findIndex((h) => Number(h[1]) === section)
  if (i < 0) return `No section ${section}. Sections are 1 to ${heads.length}.`
  const body = text.slice(heads[i].index, heads[i + 1]?.index ?? text.length).trim()
  if (!part?.trim()) return body
  const subs = [...body.matchAll(/^### (.+)$/gm)]
  const want = part.trim().toLowerCase()
  const j = subs.findIndex((m) => m[1].trim().toLowerCase().startsWith(want)) >= 0
    ? subs.findIndex((m) => m[1].trim().toLowerCase().startsWith(want))
    : subs.findIndex((m) => m[1].toLowerCase().includes(want))
  if (j < 0) return `No part "${part}" in section ${section}. Parts: ${subs.map((m) => m[1].trim()).join('; ') || 'none'}.`
  return body.slice(subs[j].index, subs[j + 1]?.index ?? body.length).trim()
}

export async function getPlaybook(name: string, section?: number, part?: string): Promise<string> {
  if (!process.env.GCG_AGENTS_GITHUB_TOKEN?.trim()) return NO_RULES_TOKEN
  if (!(PLAYBOOKS as readonly string[]).includes(name)) return `No playbook called ${name}. Playbooks: ${PLAYBOOKS.join(', ')}.`
  const hit = playbookCache.get(name)
  let text = hit && Date.now() - hit.at < TTL_MS ? hit.value : null
  if (!text) {
    const res = await gh(`playbooks/${name}.md`, true)
    if (!res.ok) throw new Error(`GitHub said ${res.status} reading playbooks/${name}.md`)
    text = await res.text()
    playbookCache.set(name, { at: Date.now(), value: text })
  }
  return playbookPart(text, section, part)
}
