import type { SupabaseClient } from '@supabase/supabase-js';
import { PRESET_DEFINITIONS } from '@/config/preset-models';
import { createAdminClient } from '@/lib/supabase/server';
import { syncUserPlanState } from '@/lib/credits/plan';

/** Preset ids a user may run on the Free tier (default trio + MiniMax). */
export const FREE_TIER_PRESET_IDS = new Set(
  PRESET_DEFINITIONS.filter((p) => p.freeTier).map((p) => p.id)
);

/**
 * Returns true when the user has an active paid subscription pass
 * (Lite / Pro / Max). Free users are limited to `FREE_TIER_PRESET_IDS`.
 */
export async function hasPaidAccess(
  userId: string,
  supabase?: SupabaseClient
): Promise<boolean> {
  const admin = supabase ?? createAdminClient();
  try {
    const state = await syncUserPlanState(userId, admin);
    return state.unlocked;
  } catch (err) {
    console.error('[credits/access] plan lookup threw:', err);
    return false;
  }
}

/** True when a preset is unavailable because the user is on the Free tier. */
export function isPresetLocked(presetId: string, paidAccess: boolean): boolean {
  if (paidAccess) return false;
  return !FREE_TIER_PRESET_IDS.has(presetId);
}
