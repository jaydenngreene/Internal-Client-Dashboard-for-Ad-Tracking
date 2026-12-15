import { Resend } from 'resend'

// Same disclosure pattern as every other unconfigured integration in this app
// (Facebook, Google Ads, etc): the code path is real and complete, but does
// nothing until a real RESEND_API_KEY exists. Read lazily (not at module load)
// so tests and a cold-start server never crash just because it's unset.
function getClient(): Resend | null {
  const apiKey = process.env.RESEND_API_KEY
  return apiKey ? new Resend(apiKey) : null
}

export async function sendEmail(to: string, subject: string, html: string): Promise<void> {
  const client = getClient()
  const from = process.env.EMAIL_FROM
  if (!client || !from) {
    console.warn(
      `[email] RESEND_API_KEY/EMAIL_FROM not configured — would have sent "${subject}" to ${maskEmail(to)}, skipping.`
    )
    return
  }
  try {
    // The Resend SDK does not throw when Resend refuses an email (unverified
    // sending domain, bad key, rate limit): it returns { error }. Log that too,
    // or a refused email leaves no trace at all.
    const res = (await client.emails.send({ from, to, subject, html })) as { data?: { id?: string } | null; error?: { name?: string; message?: string } | null }
    if (res?.error) {
      console.error(`[email] Resend refused "${subject}" to ${maskEmail(to)}: ${res.error.name ?? 'error'}: ${res.error.message ?? ''}`)
    } else {
      console.log(`[email] sent "${subject}" to ${maskEmail(to)} (id ${res?.data?.id ?? 'unknown'})`)
    }
  } catch (err) {
    // Never let a failed email send break the request that triggered it (e.g.
    // /auth/forgot-password always responds the same way whether or not the
    // email actually goes out, to avoid leaking which emails have accounts).
    console.error(`[email] failed to send "${subject}" to ${maskEmail(to)}:`, (err as Error).message)
  }
}

/** "jo***@example.com": enough to tell attempts apart in logs without the full address. */
export function maskEmail(to: string): string {
  const [user, domain] = to.split('@')
  if (!domain) return '[REDACTED]'
  return `${user.slice(0, 2)}***@${domain}`
}

export function sendPasswordResetEmail(to: string, resetUrl: string): Promise<void> {
  return sendEmail(
    to,
    'Reset your password',
    `<p>Someone requested a password reset for this account.</p>
     <p><a href="${resetUrl}">Click here to set a new password</a>. This link expires in 1 hour.</p>
     <p>If you didn't request this, you can safely ignore this email.</p>`
  )
}

export function sendVerificationEmail(to: string, verifyUrl: string): Promise<void> {
  return sendEmail(
    to,
    'Verify your email',
    `<p>Confirm this is your email address to finish setting up your account.</p>
     <p><a href="${verifyUrl}">Click here to verify</a>.</p>`
  )
}

// 2026-12-14: Sales, Ad spend, Return on ad spend and Orders only. No profit
// or ROI. Return on ad spend is the one client number (store sales / ad
// spend without custom costs, lib/metrics getBlendedMer).
export interface ScheduledReportSummary {
  clientName: string
  from: string
  to: string
  adSpend: number
  sales: number
  roas: number | null
  orders: number
  currency: string
  goalLine?: string | null
}

const escapeHtml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const money = (n: number, currency: string) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 0 }).format(n)

// Step 57 — the periodic (weekly/monthly) account summary a client owner opts
// into via clients.report_schedule_frequency. Numbers come from the one
// client ROAS (lib/metrics getBlendedMer), never profit or ROI.
export function sendScheduledReportEmail(to: string, s: ScheduledReportSummary): Promise<void> {
  return sendEmail(to, `${s.clientName} performance summary: ${s.from} to ${s.to}`, scheduledReportHtml(s))
}

export function scheduledReportHtml(s: ScheduledReportSummary): string {
  return (
    `<p>Here's how <strong>${s.clientName}</strong> performed from ${s.from} to ${s.to}:</p>
     <ul>
       <li>Sales (store total, refunds excluded): ${money(s.sales, s.currency)}</li>
       <li>Ad spend: ${money(s.adSpend, s.currency)}</li>
       <li>Return on ad spend: ${s.roas === null ? 'n/a (no ad spend in this window)' : `$${s.roas.toFixed(2)} in sales for every $1 spent`}</li>
       <li>Orders: ${s.orders}</li>
     </ul>
     ${s.goalLine ? `<p>${escapeHtml(s.goalLine)}</p>` : ''}
     <p>Log in to the dashboard for the full breakdown by campaign and source.</p>
     <p style="color:#888;font-size:12px">You're receiving this because scheduled reports are enabled for this client in Settings. You can turn this off there at any time.</p>`
  )
}
