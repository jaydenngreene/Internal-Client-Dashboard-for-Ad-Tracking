import { describe, it, expect } from 'vitest'
import { accessChecklist, joinMessage } from '../slackJoin'

describe('client join welcome', () => {
  it('asks ecommerce for Shopify, service businesses for their CRM', () => {
    expect(accessChecklist('ecommerce').join()).toContain('Shopify')
    expect(accessChecklist('call').join()).toContain('Google Business Profile')
    expect(accessChecklist('info_product').join()).toContain('booking calendar')
    expect(accessChecklist('lead_gen').join()).not.toContain('Shopify')
  })
  it('tags them and links kickoff and the ICA form when there is one', () => {
    const m = joinMessage('U1', 'Sam', 'OKO', ['x'], 'https://k/ica/t')
    expect(m).toContain('<@U1>')
    expect(m).toContain('Book your kickoff call')
    expect(m).toContain('https://k/ica/t')
    expect(joinMessage('U1', '', 'OKO', ['x'], null)).not.toContain('ICA')
  })
})
