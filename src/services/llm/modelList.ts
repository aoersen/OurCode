/**
 * Display helpers for the model pickers.
 *
 * A provider's /models response is not the whole truth: relays often accept
 * model ids they never list, and a config's default model can be typed by
 * hand. The picker must still show that current choice — otherwise the model
 * the user configured looks like it disappeared, and there is no row to see
 * which model the next message will run on.
 */
import { lookupModelMetadata } from '@shared/constants'
import { getCatalogModel } from '@shared/modelCatalog'
import type { ModelInfo } from '@/types'
import { getKnownContextWindow } from './modelDefaults'

/**
 * Return `models` with a synthetic entry for `currentModelId` when the list
 * does not contain it. The synthetic entry carries whatever catalog/metadata
 * knows about the id, so badges (context, vision, tools) stay honest; unknown
 * ids simply render without them.
 */
export function withCurrentModel(models: ModelInfo[], currentModelId: string): ModelInfo[] {
  const id = (currentModelId || '').trim()
  if (!id || models.some((m) => m.id === id)) return models
  const meta = lookupModelMetadata(id)
  const catalog = getCatalogModel(id)
  return [
    {
      id,
      name: id,
      isFree: false,
      isFavorite: false,
      contextWindow: getKnownContextWindow(id),
      maxOutputTokens: catalog?.maxOutputTokens,
      inputModalities: catalog?.inputModalities,
      outputModalities: catalog?.outputModalities,
      capabilities: catalog?.capabilities,
      reasoningLevels: catalog?.reasoningLevels,
      vision: meta?.vision ?? catalog?.inputModalities.includes('image'),
      functionCall: meta?.functionCall ?? catalog?.capabilities.includes('tool_call'),
    },
    ...models,
  ]
}

/** True when the current model is absent from the provider's own list. */
export function isCurrentModelUnlisted(models: ModelInfo[], currentModelId: string): boolean {
  const id = (currentModelId || '').trim()
  return !!id && !models.some((m) => m.id === id)
}
