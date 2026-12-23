import { PRESET_DEFINITIONS } from '@/config/preset-models';
import { PROVIDER_REGISTRY } from '@/lib/providers/registry';
import type { ProviderId, ProviderProtocol } from '@/types/config';

export type UtilityPurpose = 'compact' | 'vote-prepare' | 'report';

export interface UtilityModelCandidate {
  id: string;
  modelId: string;
  providerId: string;
  displayName?: string;
  apiKey?: string;
  isPreset?: boolean;
  baseUrl?: string;
}

export interface ResolvedUtilityModel {
  id: string;
  modelId: string;
  providerId: ProviderId;
  protocol: ProviderProtocol;
  displayName: string;
  apiKey: string;
  baseUrl: string;
  isPreset: boolean;
}

// Lowercase preset IDs matching PRESET_DEFINITIONS exactly.
// Compaction and vote-prepare are input-heavy (~8:1) so DeepSeek V4.1 Flash 1214 ($0.019/$0.13)
// is cheapest, followed by GPT-6 Luna Pro ($0.10/$0.50); long-form reports prefer Claude Haiku 5.5 ($0.10/$0.50).
const PREFERRED_PRESET_IDS: Record<UtilityPurpose, string[]> = {
  compact: ['deepseek', 'gpt-luna', 'claude-haiku', 'minimax'],
  'vote-prepare': ['deepseek', 'gpt-luna', 'claude-haiku', 'minimax'],
  report: ['claude-haiku', 'gpt-luna', 'deepseek', 'minimax'],
};

/**
 * Resolve a server-side utility model for platform-borne auxiliary tasks
 * (context compaction, vote option extraction, meeting minutes/reports).
 *
 * Uses case-insensitive preset matching and falls back to user-supplied BYOK
 * models when running in OSS mode without server preset keys.
 */
export function selectUtilityModel(
  purpose: UtilityPurpose,
  fallbackCandidates?: UtilityModelCandidate[]
): ResolvedUtilityModel | null {
  const preferredOrder = PREFERRED_PRESET_IDS[purpose];

  // 1. Try preferred presets in exact cost/quality priority order
  for (const targetId of preferredOrder) {
    const preset = PRESET_DEFINITIONS.find(
      (p) => p.id.toLowerCase() === targetId.toLowerCase() && !!p.apiKey
    );
    if (preset) {
      const resolved = resolveFromPreset(preset);
      if (resolved) return resolved;
    }
  }

  // 2. Fallback to any configured preset with an API key
  for (const preset of PRESET_DEFINITIONS) {
    if (!preset.apiKey) continue;
    const resolved = resolveFromPreset(preset);
    if (resolved) return resolved;
  }

  // 3. Fallback to caller-provided BYOK models (OSS self-hosted mode)
  if (fallbackCandidates?.length) {
    for (const candidate of fallbackCandidates) {
      let apiKey = candidate.apiKey;
      let baseUrl = candidate.baseUrl;
      if (candidate.isPreset) {
        const preset = PRESET_DEFINITIONS.find(
          (p) => p.id.toLowerCase() === candidate.id.toLowerCase()
        );
        apiKey = preset?.apiKey;
        baseUrl = preset?.baseUrl ?? baseUrl;
      }
      if (!apiKey) continue;
      const provider = PROVIDER_REGISTRY[candidate.providerId as ProviderId];
      if (!provider) continue;
      return {
        id: candidate.id,
        modelId: candidate.modelId,
        providerId: candidate.providerId as ProviderId,
        protocol: provider.protocol,
        displayName: candidate.displayName || candidate.modelId,
        apiKey,
        baseUrl: baseUrl || provider.defaultBaseUrl,
        isPreset: !!candidate.isPreset,
      };
    }
  }

  return null;
}

function resolveFromPreset(
  preset: (typeof PRESET_DEFINITIONS)[number]
): ResolvedUtilityModel | null {
  const provider = PROVIDER_REGISTRY[preset.providerId];
  if (!provider || !preset.apiKey) return null;
  return {
    id: preset.id,
    modelId: preset.modelId,
    providerId: preset.providerId,
    protocol: provider.protocol,
    displayName: preset.displayName,
    apiKey: preset.apiKey,
    baseUrl: preset.baseUrl || provider.defaultBaseUrl,
    isPreset: true,
  };
}
