import { usesOpenAI } from '../providers/OpenAIProvider';
import type { MitramSettings } from '../storage/settings';

/** One model to offer, and what to say about it. */
export interface ModelOption {
  name: string;
  /** Why it is in the list, and which endpoint it talks to. Empty when there is nothing to add. */
  note: string;
}

/**
 * The models to offer, in the order they should appear.
 *
 * The one in use comes first, then the one from settings, then the rest. Listing the current
 * model first matters because it is often not the settings one — it was chosen for this window
 * and would otherwise be buried among names that look just like it.
 *
 * Duplicates are dropped: the same name can easily appear in both `models` and `openai.models`,
 * and offering it twice makes the two look like different models.
 */
export function modelOptions(settings: MitramSettings, current: string): ModelOption[] {
  const names = [...new Set([current, settings.model, ...settings.models, ...settings.openai.models].filter(Boolean))];
  return names.map((name) => ({
    name,
    note: [name === current ? 'current' : name === settings.model ? 'from settings' : '', usesOpenAI(settings, name) ? 'OpenAI endpoint' : '']
      .filter(Boolean)
      .join(' · '),
  }));
}

/**
 * What to store for a chosen model.
 *
 * `undefined` means "follow the setting": storing nothing lets a later change to `mitram.model`
 * take effect, where storing the same name would pin this window to today's value for ever.
 */
export function modelToStore(settings: MitramSettings, chosen: string): string | undefined {
  return chosen === settings.model ? undefined : chosen;
}
