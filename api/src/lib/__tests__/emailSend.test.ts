import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const send = vi.fn()
vi.mock('resend', () => ({ Resend: class { emails = { send } } }))

import { sendEmail, maskEmail } from '../email'

describe('sendEmail logging', () => {
  let err: ReturnType<typeof vi.spyOn>, log: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    process.env.RESEND_API_KEY = 'test-key'
    process.env.EMAIL_FROM = 'Kado <no-reply@example.com>'
    send.mockReset()
    err = vi.spyOn(console, 'error').mockImplementation(() => {})
    log = vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    err.mockRestore(); log.mockRestore()
    delete process.env.RESEND_API_KEY; delete process.env.EMAIL_FROM
  })

  it('logs when Resend refuses the email (returns error, does not throw)', async () => {
    send.mockResolvedValue({ data: null, error: { name: 'validation_error', message: 'The example.com domain is not verified' } })
    await expect(sendEmail('someone@example.org', 'Verify your email', '<p>x</p>')).resolves.toBeUndefined()
    expect(err).toHaveBeenCalledTimes(1)
    const line = String(err.mock.calls[0][0])
    expect(line).toContain('Resend refused "Verify your email"')
    expect(line).toContain('domain is not verified')
    expect(line).toContain('so***@example.org')
    expect(line).not.toContain('someone@')
  })

  it('logs the Resend id when the email is accepted', async () => {
    send.mockResolvedValue({ data: { id: 're_123' }, error: null })
    await sendEmail('a@b.com', 'Hi', '<p>x</p>')
    expect(err).not.toHaveBeenCalled()
    expect(String(log.mock.calls[0][0])).toContain('id re_123')
  })

  it('still never throws when the SDK throws', async () => {
    send.mockRejectedValue(new Error('network down'))
    await expect(sendEmail('a@b.com', 'Hi', '<p>x</p>')).resolves.toBeUndefined()
    expect(String(err.mock.calls[0][0])).toContain('failed to send')
  })

  it('masks addresses', () => {
    expect(maskEmail('someone@example.org')).toBe('so***@example.org')
    expect(maskEmail('nope')).toBe('[REDACTED]')
  })
})
