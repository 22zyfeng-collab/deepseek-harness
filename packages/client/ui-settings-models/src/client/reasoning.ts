/**
 * Schema-driven reasoning-level editing for pi-ai model profiles.
 *
 * Selectable level ids come from the adapter's serialized Config schema. The
 * helpers keep those opaque ids and their provider-facing spellings separate,
 * so adding a future level to pi-ai does not require a matching UI release.
 */

import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import {
  nodeAtPath, rehydrateSchema, type SchemaNode,
} from '@deepseek-ai/dsh-client-schema-form'
import type { ModelsKey } from './locales.ts'

/** A model's explicit reasoning mode in the settings document. */
export type ReasoningMode = 'inherit' | 'disabled' | 'custom'

/** Provider-facing values keyed by adapter-owned reasoning level ids. */
export type ReasoningEffortsDraft = Record<string, string | null>

/** Validation keys contributed by reasoning-level editing. */
export type ReasoningValidationKey =
  | 'modelReasoningNeedsThinkingLevel'
  | 'modelReasoningValueRequired'

/** One invalid model row and, when applicable, the level that failed. */
export interface ReasoningValidationFailure {
  /** Zero-based model position. */
  index: number
  /** Localized message key. */
  key: ReasoningValidationKey
  /** Level whose API value is invalid. */
  level?: string
}

/** A dict key that cannot collide with a configured provider route. */
const PROBE_ROUTE = '\u0000reasoning-levels'

/** Known presentation names; unrecognized ids render verbatim. */
const LEVEL_LABELS: Readonly<Record<string, ModelsKey>> = {
  off: 'reasoning_off',
  minimal: 'reasoning_minimal',
  low: 'reasoning_low',
  medium: 'reasoning_medium',
  high: 'reasoning_high',
  xhigh: 'reasoning_xhigh',
  max: 'reasoning_max',
}

/** Ordered string constants declared by one union node. */
function stringConstants(node: SchemaNode | undefined): string[] {
  if (node?.type !== 'union' || node.list === undefined) return []
  const values: string[] = []
  const seen = new Set<string>()
  for (const candidate of node.list) {
    if (candidate.type !== 'const' || typeof candidate.value !== 'string' || seen.has(candidate.value)) continue
    seen.add(candidate.value)
    values.push(candidate.value)
  }
  return values
}

/**
 * Read pi-ai's ordered reasoning level ids from the dict key schema.
 * @param namespace - the llm-pi-ai settings view.
 * @returns level ids in schema order, or an empty list when the field is absent.
 */
export function reasoningLevelChoices(namespace: SettingsNamespaceView | undefined): string[] {
  if (namespace === undefined) return []
  const root = rehydrateSchema(namespace.schema)
  const field = nodeAtPath(root, ['providers', PROBE_ROUTE, 'models', '0', 'reasoningEfforts'])
  if (field?.type !== 'union' || field.list === undefined) return []
  const dictionary = field.list.find(candidate => candidate.type === 'dict')
  return stringConstants(dictionary?.sKey as SchemaNode | undefined)
}

/**
 * Resolve a localized level name without assuming the schema's ids are fixed.
 * @param level - adapter-owned reasoning level id.
 * @param t - Models settings locale lookup.
 * @returns the known localized label, or the original id for a future level.
 */
export function reasoningLevelLabel(level: string, t: (key: ModelsKey) => string): string {
  const key = LEVEL_LABELS[level]
  return key === undefined ? level : t(key)
}

/**
 * Whether a value is the editable dict form of `reasoningEfforts`.
 * @param value - candidate settings value.
 * @returns whether the value is an editable custom map.
 */
export function isReasoningEffortsDraft(value: unknown): value is ReasoningEffortsDraft {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Interpret the three public configuration forms.
 * @param value - current `reasoningEfforts` value.
 * @returns inherit for absence, disabled for false, otherwise custom.
 */
export function reasoningModeOf(value: unknown): ReasoningMode {
  if (value === undefined) return 'inherit'
  if (value === false) return 'disabled'
  return 'custom'
}

/**
 * Materialize a selected mode for storage on a model draft.
 * @param mode - requested explicit mode.
 * @param previous - existing value, retained when it is already a custom map.
 * @param remembered - last custom map from this editing session.
 * @returns the corresponding settings value; undefined means remove the field.
 */
export function reasoningEffortsForMode(
  mode: ReasoningMode,
  previous: unknown,
  remembered?: unknown,
): ReasoningEffortsDraft | false | undefined {
  if (mode === 'inherit') return undefined
  if (mode === 'disabled') return false
  if (isReasoningEffortsDraft(previous)) return { ...previous }
  return isReasoningEffortsDraft(remembered) ? { ...remembered } : {}
}

/**
 * Add or remove one level without changing the other provider mappings.
 * @param previous - current custom map.
 * @param level - schema-provided level id.
 * @param selected - whether the level is offered.
 * @param remembered - last wire value used for this level in the editing session.
 * @returns a detached custom map; a new level starts with its identity spelling.
 */
export function toggleReasoningLevel(
  previous: unknown,
  level: string,
  selected: boolean,
  remembered?: string | null,
): ReasoningEffortsDraft {
  const next = isReasoningEffortsDraft(previous) ? { ...previous } : {}
  if (selected) next[level] = remembered === undefined ? level : remembered
  else Reflect.deleteProperty(next, level)
  return next
}

/**
 * Update one provider-facing spelling in a detached custom map.
 * @param previous - current custom map.
 * @param level - selected level id.
 * @param value - field text; blank Off means the adapter's nullable omission form.
 * @returns the updated custom map.
 */
export function setReasoningWireValue(
  previous: unknown,
  level: string,
  value: string,
): ReasoningEffortsDraft {
  const next = isReasoningEffortsDraft(previous) ? { ...previous } : {}
  next[level] = level === 'off' && value.length === 0 ? null : value
  return next
}

/**
 * Validate custom reasoning maps before they reach settings schema validation.
 * @param value - drafted model array.
 * @returns the first invalid row, or undefined when every reasoning form is usable.
 */
export function validateReasoningEfforts(value: unknown): ReasoningValidationFailure | undefined {
  if (!Array.isArray(value)) return undefined
  for (const [index, model] of value.entries()) {
    if (typeof model !== 'object' || model === null || Array.isArray(model)) continue
    const efforts = (model as Record<string, unknown>)['reasoningEfforts']
    if (!isReasoningEffortsDraft(efforts)) continue
    const entries = Object.entries(efforts)
    if (!entries.some(([level]) => level !== 'off')) {
      return { index, key: 'modelReasoningNeedsThinkingLevel' }
    }
    const invalid = entries.find(([level, wire]) => level !== 'off'
      && (typeof wire !== 'string' || wire.length === 0))
    if (invalid !== undefined) {
      return { index, key: 'modelReasoningValueRequired', level: invalid[0] }
    }
  }
  return undefined
}
