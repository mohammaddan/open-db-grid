import { describe, expect, it } from 'vitest'
import { connectionEnvironment } from '@shared/models/connection'
import { DEFAULT_SETTINGS, normalizeSettings } from '@shared/models/settings'

const conn = (over: Partial<{ production: boolean; tags: string[]; color: string; accessMode: 'read-write' | 'read-only' }> = {}) => ({
  production: false,
  tags: [] as string[],
  color: 'blue',
  accessMode: 'read-write' as const,
  ...over
})
const on = { tags: true }

describe('connectionEnvironment', () => {
  it('tints a production connection in its own color', () => {
    expect(connectionEnvironment(conn({ production: true, color: 'orange' }), on)).toEqual({
      kind: 'production',
      color: '#f97316',
      byTag: false
    })
  })

  it('falls back to red for the default or an unknown color', () => {
    expect(connectionEnvironment(conn({ production: true, color: 'slate' }), on)).toMatchObject({ color: '#ef4444' })
    expect(connectionEnvironment(conn({ production: true, color: 'no-such' }), on)).toMatchObject({ color: '#ef4444' })
  })

  it('counts a prod or production tag, in any case, unless tags are off', () => {
    for (const tag of ['prod', 'Production', ' PROD '])
      expect(connectionEnvironment(conn({ tags: ['eu', tag] }), on), tag).toMatchObject({ kind: 'production', byTag: true })
    expect(connectionEnvironment(conn({ tags: ['prod'] }), { tags: false })).toBeNull()
    expect(connectionEnvironment(conn({ tags: ['production-like', 'preprod'] }), on)).toBeNull()
  })

  it('labels read-only quietly, and production wins over it', () => {
    expect(connectionEnvironment(conn({ accessMode: 'read-only' }), on)).toEqual({ kind: 'read-only' })
    expect(connectionEnvironment(conn({ accessMode: 'read-only', production: true }), on)).toMatchObject({ kind: 'production' })
  })

  it('shows nothing for an ordinary connection or none', () => {
    expect(connectionEnvironment(conn(), on)).toBeNull()
    expect(connectionEnvironment(undefined, on)).toBeNull()
  })
})

describe('appearance settings', () => {
  it('defaults to band and frame, tags counted', () => {
    expect(DEFAULT_SETTINGS.appearance).toEqual({ productionTint: 'frame', tintFromTags: true })
  })

  it('keeps valid values and replaces bad ones', () => {
    expect(normalizeSettings({ appearance: { productionTint: 'band', tintFromTags: false } }).appearance).toEqual({
      productionTint: 'band',
      tintFromTags: false
    })
    expect(normalizeSettings({ appearance: { productionTint: 'neon', tintFromTags: 'yes' } }).appearance).toEqual(
      DEFAULT_SETTINGS.appearance
    )
  })
})
