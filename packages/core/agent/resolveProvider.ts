import { AnthropicProvider } from '../providers/AnthropicProvider';
import type { ModelProvider } from '../providers/ModelProvider';
import { OpenAIProvider, openAIEndpointProblem, usesOpenAI } from '../providers/OpenAIProvider';
import type { SecretStore } from '../storage/secrets';
import type { MitramSettings } from '../storage/settings';

/**
 * Which provider a run will talk to, and the key it will use.
 *
 * The key is read here, from secret storage, and goes straight into the provider. It is returned
 * only so the caller can register it with the logger as a value to redact; it must never be put
 * into a message to the UI, written to settings, or included in an error shown to the user.
 */
export type ProviderChoice =
  | { ok: false; message: string }
  | { ok: true; kind: 'openai' | 'anthropic'; apiKey: string; provider: ModelProvider };

/**
 * Picks the provider for a model, fetches its key and checks the endpoint is usable.
 *
 * Which key is fetched follows which provider is chosen, so an Azure key is never sent to OpenAI
 * or the other way round. A bad endpoint is reported before a missing key, because an endpoint
 * that cannot be used makes the key irrelevant.
 */
export async function resolveProvider(deps: {
  settings: MitramSettings;
  model: string;
  secrets: Pick<SecretStore, 'getApiKey' | 'getOpenAIKey'>;
}): Promise<ProviderChoice> {
  const { settings, model, secrets } = deps;
  const openai = usesOpenAI(settings, model);
  const apiKey = openai ? await secrets.getOpenAIKey() : await secrets.getApiKey();
  const problem = openai
    ? openAIEndpointProblem(settings.openai.endpoint)
    : !settings.endpoint
      ? 'No endpoint configured. Set "mitram.endpoint" in your user settings to your Azure Foundry URL, or "mitram.openai.endpoint" for an OpenAI model.'
      : null;
  if (problem || !apiKey) {
    return { ok: false, message: problem ?? `No API key set. Run "M.I.T.R.A.M: Set ${openai ? 'OpenAI ' : ''}API Key".` };
  }

  const provider: ModelProvider = openai
    ? new OpenAIProvider({
        endpoint: settings.openai.endpoint,
        apiKey,
        model,
        apiVersion: settings.openai.apiVersion,
        maxTokens: settings.maxTokens,
      })
    : new AnthropicProvider({
        baseURL: settings.endpoint,
        apiKey,
        model,
        maxTokens: settings.maxTokens,
        promptCaching: settings.promptCaching,
        reasoning: settings.showReasoning,
      });

  return { ok: true, kind: openai ? 'openai' : 'anthropic', apiKey, provider };
}
