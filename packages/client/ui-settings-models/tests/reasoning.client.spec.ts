/** Schema-derived reasoning choices and lossless custom-map operations. */
import { describe, expect, it } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import { en } from '../src/client/locales.ts'
import {
  reasoningEffortsForMode, reasoningLevelChoices, reasoningLevelLabel, reasoningModeOf,
  setReasoningWireValue, toggleReasoningLevel, validateReasoningEfforts,
} from '../src/client/reasoning.ts'

function namespaceWithLevels(levels: string[]): SettingsNamespaceView {
  const schema = Schema.object({
    providers: Schema.dict(Schema.object({
      models: Schema.array(Schema.object({
        reasoningEfforts: Schema.union([
          Schema.const(false),
          Schema.dict(Schema.union([Schema.string(), Schema.const(null)]), Schema.union(levels)),
        ]),
      })),
    })),
  })
  return {
    ns: 'llm-pi-ai',
    schema: JSON.parse(JSON.stringify(schema.toJSON())) as unknown,
    value: {},
    base: {},
    user: {},
    applies: 'live',
    secrets: [],
    revision: 1,
  }
}

describe('reasoningLevelChoices', () => {
  it('uses the dict key schema order and keeps future ids opaque', () => {
    const namespace = namespaceWithLevels(['max', 'off', 'turbo', 'low'])
    expect(reasoningLevelChoices(namespace)).toEqual(['max', 'off', 'turbo', 'low'])
    expect(reasoningLevelLabel('max', key => en[key])).toBe(en.reasoning_max)
    expect(reasoningLevelLabel('xhigh', key => en[key])).toBe('Xhigh')
    expect(reasoningLevelLabel('turbo', key => en[key])).toBe('turbo')
  })

  it('offers nothing when the namespace or field is absent', () => {
    expect(reasoningLevelChoices(undefined)).toEqual([])
    const namespace = namespaceWithLevels(['high'])
    namespace.schema = JSON.parse(JSON.stringify(Schema.object({}).toJSON())) as unknown
    expect(reasoningLevelChoices(namespace)).toEqual([])
  })
})

describe('reasoning effort drafts', () => {
  it('round-trips the three public forms', () => {
    expect(reasoningModeOf(undefined)).toBe('inherit')
    expect(reasoningModeOf(false)).toBe('disabled')
    expect(reasoningModeOf({ high: 'high' })).toBe('custom')
    expect(reasoningEffortsForMode('inherit', { high: 'high' })).toBeUndefined()
    expect(reasoningEffortsForMode('disabled', { high: 'high' })).toBe(false)
    expect(reasoningEffortsForMode('custom', false)).toEqual({})
    expect(reasoningEffortsForMode('custom', false, { max: 'ultra' })).toEqual({ max: 'ultra' })
  })

  it('adds identity values and preserves non-identity sibling mappings', () => {
    const withLow = toggleReasoningLevel({ max: 'ultra' }, 'low', true)
    expect(withLow).toEqual({ max: 'ultra', low: 'low' })
    expect(toggleReasoningLevel(withLow, 'low', false)).toEqual({ max: 'ultra' })
    expect(toggleReasoningLevel({}, 'max', true, 'ultra')).toEqual({ max: 'ultra' })
    expect(setReasoningWireValue(withLow, 'off', 'none')).toEqual({
      max: 'ultra',
      low: 'low',
      off: 'none',
    })
    expect(setReasoningWireValue(withLow, 'off', '')).toEqual({
      max: 'ultra',
      low: 'low',
      off: null,
    })
  })

  it('rejects empty and only-off custom maps plus blank non-off values', () => {
    expect(validateReasoningEfforts([{ id: 'empty', reasoningEfforts: {} }])).toEqual({
      index: 0,
      key: 'modelReasoningNeedsThinkingLevel',
    })
    expect(validateReasoningEfforts([{ id: 'off', reasoningEfforts: { off: 'none' } }])).toEqual({
      index: 0,
      key: 'modelReasoningNeedsThinkingLevel',
    })
    expect(validateReasoningEfforts([{ id: 'blank', reasoningEfforts: { high: '' } }])).toEqual({
      index: 0,
      key: 'modelReasoningValueRequired',
      level: 'high',
    })
    expect(validateReasoningEfforts([
      { id: 'valid', reasoningEfforts: { off: null, max: 'ultra' } },
    ])).toBeUndefined()
  })
})
