/**
 * Model Update Release Manifest.
 *
 * Bump `MODEL_UPDATE_VERSION` and update the lists below whenever preset models
 * are refreshed so logged-in users see the one-time Codex/Antigravity-style
 * announcement modal on their next visit.
 */
export const MODEL_UPDATE_VERSION = '2026-12-14-ultra-refresh';

export const MODEL_UPDATE_DATE_LABEL = '2026.12';

export interface ModelUpdateHighlight {
  modelId: string;
  displayName: string;
  badge: 'Ultra' | 'Flagship' | 'Free';
  descKey: string;
}

export interface ModelUpdateCompactItem {
  modelId: string;
  displayName: string;
  badge: 'Flagship' | 'Free';
}

/** Primary featured models rendered as rich spotlight rows in the modal. */
export const MODEL_UPDATE_SPOTLIGHTS: ModelUpdateHighlight[] = [
  {
    modelId: 'openai/gpt-6.3-astra',
    displayName: 'GPT-6.3 Astra',
    badge: 'Ultra',
    descKey: 'modelUpdate.astraDesc',
  },
  {
    modelId: 'anthropic/claude-fable-5.2',
    displayName: 'Claude Fable 5.2',
    badge: 'Ultra',
    descKey: 'modelUpdate.fableDesc',
  },
];

/** Additional newly upgraded models shown cleanly below the spotlight pair. */
export const MODEL_UPDATE_UPGRADES: ModelUpdateCompactItem[] = [
  {
    modelId: 'google/gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    badge: 'Flagship',
  },
  {
    modelId: 'openai/gpt-6.2-sol-pro',
    displayName: 'GPT-6.2 Sol Pro',
    badge: 'Flagship',
  },
  {
    modelId: 'qwen/qwen4-max',
    displayName: 'Qwen4 Max',
    badge: 'Flagship',
  },
  {
    modelId: 'minimax/minimax-m4',
    displayName: 'MiniMax M4',
    badge: 'Flagship',
  },
];

const STORAGE_PREFIX = 'llmconclave-seen-model-update:';

export function hasSeenModelUpdate(scopeId: string): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return localStorage.getItem(`${STORAGE_PREFIX}${scopeId}`) === MODEL_UPDATE_VERSION;
  } catch {
    return true;
  }
}

export function markModelUpdateSeen(scopeId: string): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(`${STORAGE_PREFIX}${scopeId}`, MODEL_UPDATE_VERSION);
  } catch {
    // Ignore storage quota / private mode failures
  }
}
