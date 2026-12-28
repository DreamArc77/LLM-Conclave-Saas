import type { ProviderId } from '@/types/config';
import type { ReasoningEffort } from '@/lib/providers/types';

export interface PresetDefinition {
  id: string;
  providerId: ProviderId;
  modelId: string;
  displayName: string;
  baseUrl?: string;
  apiKey: string;
  /** Fixed credit cost each time this model speaks in a debate round. Edit to adjust pricing. */
  creditsPerRound: number;
  /** Whether this model is enabled by default when first synced to a new user's config. */
  defaultEnabled?: boolean;
  /**
   * Whether the model is usable with welcome/free credits. The free-tier set is
   * strictly the default trio (DeepSeek V4.1 Flash + Claude Haiku 5.5 + GPT-6 Luna Pro);
   * every Flagship and Ultra preset requires a subscription pass.
   */
  freeTier?: boolean;
  /** Hard completion-token cap per debate turn (provider length cap). */
  maxOutputTokens?: number;
  /** Prompt-token budget before older debate context is trimmed. */
  maxInputTokens?: number;
  /** OpenRouter reasoning-token cap (mutually exclusive with reasoningEffort). */
  reasoningMaxTokens?: number;
  /** OpenRouter unified reasoning effort level; presets default to 'low' in debate relay. */
  reasoningEffort?: ReasoningEffort;
  /** Badge label shown on the model card (e.g. "Lite", "Balance", "Flagship", "Ultra"). Omit to show no badge. */
  badge?: string;
  /** Metadata for AI agents selecting models via /api/agent/models. */
  agentMeta?: {
    strengths: string[];
    /** 'lite' = budget | 'standard' = balanced | 'pro' = flagship */
    tier: 'lite' | 'standard' | 'pro';
  };
}

/**
 * Preset models — edit this array to configure models available to all visitors.
 * This file is server-side only; API keys are never sent to browsers.
 *
 * Pricing config (operator-editable):
 *   creditsPerRound  — fixed credit cost per model per round. When swapping in a
 *                      newer model, scale it by the OpenRouter price ratio of the
 *                      two models (4:1 input:output token blend) so each slot's
 *                      credit/price multiple stays constant.
 *   defaultEnabled   — whether new users get this model turned on by default
 *   freeTier         — whether welcome/free credits may use this model (paid unlocks the rest)
 *
 * Pricing audit (2026-12-14, live OpenRouter list prices in USD per 1M tokens):
 *   blended = (4 × input + 1 × output) / 5
 *   Gemini 3.8 Flash ($0.825 / $4.125) is the anchor at 80 credits → 53.87 credits per blended $/1M.
 *   Every slot below sits at or above that anchor-derived floor:
 *   - openai:       gpt-6.1-sol-pro -> gpt-6.2-sol-pro ($2/$10, unchanged 194 cr)
 *   - Qwen:         qwen3.8-max-prime -> qwen4-max ($1.425/$4.275, 330 -> 125 cr, floor ≈ 108)
 *   - gemini-argon: gemini-4-argon (now $4/$20) -> gemini-4-neon ($3/$15, 195 -> 295 cr, floor ≈ 291)
 *   - minimax:      minimax-m3.1-flash -> minimax-m4 ($0.80/$3.10, 28 -> 72 cr, floor ≈ 68)
 *   - free trio:    deepseek-v4.1-flash-1214 ($0.019/$0.13), claude-haiku-5.5 ($0.10/$0.50),
 *                   gpt-6-luna-pro ($0.10/$0.50) — 45 cr each (135 cr/round total, ~79% lower API cost)
 *   - Ultra tier:   added openai/gpt-6.3-astra & anthropic/claude-fable-5.2 ($8/$40, 780 cr, floor ≈ 776)
 */
export const PRESET_DEFINITIONS: PresetDefinition[] = [
  {
    id: 'deepseek',
    providerId: 'custom',
    modelId: 'deepseek/deepseek-v4.1-flash-1214',
    displayName: 'DeepSeek V4.1 Flash',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
    creditsPerRound: 45, // $0.019 / $0.13 per 1M (2026-12-14 release)
    defaultEnabled: true,
    freeTier: true,
    maxOutputTokens: 6000,
    maxInputTokens: 48000,
    reasoningMaxTokens: 1024,
    badge: 'Lite',
    agentMeta: { strengths: ['logical', 'concise', 'fast'], tier: 'lite' },
  },
  {
    id: 'claude-haiku',
    providerId: 'custom',
    modelId: 'anthropic/claude-haiku-5.5',
    displayName: 'Claude Haiku 5.5',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
    creditsPerRound: 45, // $0.10 / $0.50 per 1M (2026-10 release, 1M ctx)
    defaultEnabled: true,
    freeTier: true,
    maxOutputTokens: 6000,
    maxInputTokens: 40000,
    badge: 'Balance',
    agentMeta: { strengths: ['analytical', 'writing', 'balanced'], tier: 'standard' },
  },
  {
    id: 'gpt-luna',
    providerId: 'custom',
    modelId: 'openai/gpt-6-luna-pro',
    displayName: 'GPT-6 Luna Pro',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
    creditsPerRound: 45, // $0.10 / $0.50 per 1M (same price as gpt-6-luna)
    defaultEnabled: true,
    freeTier: true,
    maxOutputTokens: 6000,
    maxInputTokens: 36000,
    badge: 'Balance',
    agentMeta: { strengths: ['balanced', 'instruction-following', 'fast'], tier: 'standard' },
  },
  {
    id: 'gemini-argon',
    providerId: 'custom',
    modelId: 'google/gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
    creditsPerRound: 295, // $3 / $15 per 1M — floor ≈ 291
    defaultEnabled: false,
    maxOutputTokens: 6000,
    maxInputTokens: 40000,
    badge: 'Flagship',
    agentMeta: { strengths: ['deep-reasoning', 'coding', 'long-context'], tier: 'pro' },
  },
  {
    id: 'openai',
    providerId: 'custom',
    modelId: 'openai/gpt-6.2-sol-pro',
    displayName: 'GPT-6.2 Sol Pro',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
    creditsPerRound: 194, // $2 / $10 per 1M — floor ≈ 194
    defaultEnabled: false,
    maxOutputTokens: 6000,
    maxInputTokens: 40000,
    badge: 'Flagship',
    agentMeta: { strengths: ['reasoning', 'coding', 'instruction-following'], tier: 'pro' },
  },
  {
    id: 'claude',
    providerId: 'custom',
    modelId: 'anthropic/claude-opus-5.5',
    displayName: 'Claude Opus 5.5',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
    creditsPerRound: 388, // $4 / $20 per 1M — floor ≈ 388
    defaultEnabled: false,
    maxOutputTokens: 6000,
    maxInputTokens: 40000,
    badge: 'Flagship',
    agentMeta: { strengths: ['nuanced-reasoning', 'writing', 'safety'], tier: 'pro' },
  },
  {
    id: 'openai-astra',
    providerId: 'custom',
    modelId: 'openai/gpt-6.3-astra',
    displayName: 'GPT-6.3 Astra',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
    creditsPerRound: 780, // $8 / $40 per 1M — floor ≈ 776
    defaultEnabled: false,
    maxOutputTokens: 6000,
    maxInputTokens: 40000,
    badge: 'Ultra',
    agentMeta: { strengths: ['frontier-reasoning', 'coding', 'architecture'], tier: 'pro' },
  },
  {
    id: 'claude-fable',
    providerId: 'custom',
    modelId: 'anthropic/claude-fable-5.2',
    displayName: 'Claude Fable 5.2',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
    creditsPerRound: 780, // $8 / $40 per 1M — floor ≈ 776
    defaultEnabled: false,
    maxOutputTokens: 6000,
    maxInputTokens: 40000,
    badge: 'Ultra',
    agentMeta: { strengths: ['frontier-reasoning', 'deep-analysis', 'coding'], tier: 'pro' },
  },
  {
    id: 'xAI',
    providerId: 'custom',
    modelId: 'x-ai/grok-4.7',
    displayName: 'Grok 4.7',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
    creditsPerRound: 375, // $2 / $6 per 1M — floor ≈ 151
    defaultEnabled: false,
    maxOutputTokens: 6000,
    maxInputTokens: 48000,
    badge: 'Flagship',
    agentMeta: { strengths: ['real-time-knowledge', 'wit', 'systems-thinking'], tier: 'pro' },
  },
  {
    id: 'minimax',
    providerId: 'custom',
    modelId: 'minimax/minimax-m4',
    displayName: 'MiniMax M4',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
    creditsPerRound: 72, // $0.80 / $3.10 per 1M — floor ≈ 68
    defaultEnabled: false,
    maxOutputTokens: 6000,
    maxInputTokens: 40000,
    reasoningMaxTokens: 1024,
    badge: 'Flagship',
    agentMeta: { strengths: ['multi-agent', 'coding', 'chinese'], tier: 'pro' },
  },
  {
    id: 'kimi',
    providerId: 'custom',
    modelId: 'moonshotai/kimi-k3.1-pro',
    displayName: 'Kimi K3.1 Pro',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
    creditsPerRound: 308, // $0.23 / $8.10 per 1M — floor ≈ 98
    defaultEnabled: false,
    maxOutputTokens: 6000,
    maxInputTokens: 48000,
    badge: 'Balance',
    agentMeta: { strengths: ['long-context', 'research', 'coding'], tier: 'standard' },
  },
  {
    id: 'Qwen',
    providerId: 'custom',
    modelId: 'qwen/qwen4-max',
    displayName: 'Qwen4 Max',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
    creditsPerRound: 125, // $1.425 / $4.275 per 1M — floor ≈ 108
    defaultEnabled: false,
    maxOutputTokens: 6000,
    maxInputTokens: 40000,
    reasoningMaxTokens: 1024,
    badge: 'Flagship',
    agentMeta: { strengths: ['agentic', 'coding', 'chinese'], tier: 'pro' },
  },
];
