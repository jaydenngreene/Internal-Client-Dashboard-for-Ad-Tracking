import { describe, it, expect, vi } from 'vitest'

vi.mock('../../db', () => ({ db: { query: vi.fn() } }))

import { atLeast, canManageRole, deniedMessage, highestRole, isRole, neededFor, permits, ROLE_LABEL, ROLES, roleOrderSql } from '../access'

describe('account lead role', () => {
  it('is a real role, labelled "Account lead", ranked between media buyer and admin', () => {
    expect(isRole('account_lead')).toBe(true)
    expect(ROLE_LABEL.account_lead).toBe('Account lead')
    expect(ROLES.indexOf('account_lead')).toBeGreaterThan(ROLES.indexOf('media_buyer'))
    expect(ROLES.indexOf('account_lead')).toBeLessThan(ROLES.indexOf('admin'))
    expect(atLeast('account_lead', 'media_buyer')).toBe(true)
    expect(atLeast('account_lead', 'admin')).toBe(false)
    expect(atLeast('media_buyer', 'account_lead')).toBe(false)
    expect(highestRole('media_buyer', 'account_lead', 'viewer')).toBe('account_lead')
    expect(highestRole('account_lead', 'admin')).toBe('admin')
  })

  it('can do everything a media buyer can', () => {
    for (const path of ['/pause-candidates/:id/confirm', '/budget-reallocations/:id/confirm', '/clients/:id/targets', '/clients/:id/creative-tags', '/clients/:id/setup/items/:key']) {
      expect(neededFor('POST', path)).toBe('media_buyer')
      expect(permits('account_lead', neededFor('POST', path))).toBe(true)
    }
  })

  it('manages people on their clients; media buyers cannot; admin-only settings stay admin-only', () => {
    for (const [method, path] of [
      ['POST', '/clients/:id/collaborators'],
      ['PATCH', '/clients/:id/collaborators/:userId'],
      ['DELETE', '/clients/:id/collaborators/:userId'],
    ] as const) {
      const need = neededFor(method, path)
      expect(need).toBe('account_lead')
      expect(permits('account_lead', need)).toBe(true)
      expect(permits('admin', need)).toBe(true)
      expect(permits('media_buyer', need)).toBe(false)
    }
    expect(deniedMessage('media_buyer', 'account_lead')).toMatch(/Only account leads and admins/)
    expect(permits('account_lead', neededFor('POST', '/clients/:id/slack-channels'))).toBe(false)
    expect(permits('account_lead', neededFor('DELETE', '/clients/:id'))).toBe(false)
  })

  it('account leads give and change roles only up to account lead; nobody touches the owner', () => {
    expect(canManageRole('account_lead', 'media_buyer')).toBe(true)
    expect(canManageRole('account_lead', 'account_lead')).toBe(true)
    expect(canManageRole('account_lead', 'admin')).toBe(false)
    expect(canManageRole('admin', 'admin')).toBe(true)
    expect(canManageRole('owner', 'account_lead')).toBe(true)
    expect(canManageRole('media_buyer', 'viewer')).toBe(false)
    expect(canManageRole('admin', 'owner')).toBe(false)
    expect(canManageRole(null, 'viewer')).toBe(false)
  })

  it('sorts account leads right after admins', () => {
    expect(roleOrderSql('tm.role')).toMatch(/WHEN 'admin' THEN 0 WHEN 'account_lead' THEN 1 WHEN 'media_buyer' THEN 2/)
  })
})
