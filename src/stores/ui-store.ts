'use client';

import { create } from 'zustand';
import type { PlanTier } from '@/config/credit-packages';

type CreditsModalReason = 'insufficient' | 'subscription' | 'busy';

export interface CreditsModalState {
  required: number;
  balance: number;
  reason: CreditsModalReason;
  modelName?: string;
  planTier?: PlanTier;
  usagePercent?: number;
}

interface UIState {
  sidebarOpen: boolean;
  settingsOpen: boolean;
  creditsModal: CreditsModalState | null;
  toggleSidebar: () => void;
  toggleSettings: () => void;
  openSettings: () => void;
  closeSettings: () => void;
  setSidebarOpen: (open: boolean) => void;
  openCreditsModal: (
    required: number,
    balance: number,
    reason?: CreditsModalReason,
    modelName?: string,
    meta?: { planTier?: PlanTier; usagePercent?: number }
  ) => void;
  closeCreditsModal: () => void;
}

export const useUIStore = create<UIState>()((set) => ({
  sidebarOpen: false,
  settingsOpen: false,
  creditsModal: null,

  toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),
  toggleSettings: () => set((state) => ({ settingsOpen: !state.settingsOpen })),
  openSettings: () => set({ settingsOpen: true }),
  closeSettings: () => set({ settingsOpen: false }),
  setSidebarOpen: (open) => set({ sidebarOpen: open }),
  openCreditsModal: (required, balance, reason = 'insufficient', modelName, meta) =>
    set({
      creditsModal: {
        required,
        balance,
        reason,
        modelName,
        planTier: meta?.planTier,
        usagePercent: meta?.usagePercent,
      },
    }),
  closeCreditsModal: () => set({ creditsModal: null }),
}));
