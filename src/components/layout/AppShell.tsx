'use client';

import { useCallback, useEffect, useState } from 'react';
import { Sidebar } from './Sidebar';
import { StatusBar } from './StatusBar';
import { ChatArea } from '@/components/chat/ChatArea';
import { ChatInput } from '@/components/input/ChatInput';
import { SettingsDrawer } from '@/components/settings/SettingsDrawer';
import { InsufficientCreditsModal } from '@/components/billing/InsufficientCreditsModal';
import { ModelUpdateModal } from '@/components/common/ModelUpdateModal';
import { useUIStore } from '@/stores/ui-store';
import { useConfigStore } from '@/stores/config-store';
import { useChatStore } from '@/stores/chat-store';
import { reconnectRelay } from '@/lib/relay/relay-engine';
import { consumeModelDrawerRequest } from '@/lib/model-drawer';
import { isSaasClient } from '@/lib/flags';
import { createClient } from '@/lib/supabase/client';
import { hasSeenModelUpdate, markModelUpdateSeen } from '@/config/model-updates';

export function AppShell() {
  const sidebarOpen = useUIStore((s) => s.sidebarOpen);
  const setSidebarOpen = useUIStore((s) => s.setSidebarOpen);
  const [modelUpdateScope, setModelUpdateScope] = useState<string | null>(null);

  const handleConfirmModelUpdate = useCallback(() => {
    if (modelUpdateScope) {
      markModelUpdateSeen(modelUpdateScope);
    }
    setModelUpdateScope(null);
    useUIStore.getState().openSettings();
  }, [modelUpdateScope]);

  const handleDismissModelUpdate = useCallback(() => {
    if (modelUpdateScope) {
      markModelUpdateSeen(modelUpdateScope);
    }
    setModelUpdateScope(null);
  }, [modelUpdateScope]);

  useEffect(() => {
    let active = true;

    // Sync preset models from server
    useConfigStore.getState().syncPresets();

    // Coordinate the one-time Model Update modal (for logged-in users) with the
    // existing first-visit / post-auth model drawer auto-open so the two never
    // overlap awkwardly on screen.
    const maybeAutoOpenDrawer = () => {
      const requested = consumeModelDrawerRequest();
      let firstVisit = false;
      try {
        firstVisit = localStorage.getItem('llmconclave-model-drawer-seen') !== '1';
        if (firstVisit) localStorage.setItem('llmconclave-model-drawer-seen', '1');
      } catch { /* storage unavailable — fall back to the request marker */ }

      const hasEnabledModels = useConfigStore.getState().models.some((m) => m.enabled);
      if (requested || firstVisit || !hasEnabledModels) {
        useUIStore.getState().openSettings();
      }
    };

    const checkModelUpdateAndDrawer = async () => {
      if (isSaasClient) {
        try {
          const { data } = await createClient().auth.getUser();
          if (!active) return;
          if (data.user) {
            if (!hasSeenModelUpdate(data.user.id)) {
              // Consume any queued drawer marker so it doesn't fire later;
              // confirming the update modal opens the model settings drawer.
              consumeModelDrawerRequest();
              setModelUpdateScope(data.user.id);
              return;
            }
          }
        } catch {
          // Fall through to standard drawer behavior if auth check fails
        }
      } else if (!hasSeenModelUpdate('local')) {
        consumeModelDrawerRequest();
        setModelUpdateScope('local');
        return;
      }

      if (active) {
        maybeAutoOpenDrawer();
      }
    };

    void checkModelUpdateAndDrawer();

    let authUnsubscribe: (() => void) | null = null;
    if (isSaasClient) {
      try {
        const supabase = createClient();
        const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
          if (!active) return;
          if (event === 'SIGNED_IN' && session?.user && !hasSeenModelUpdate(session.user.id)) {
            setModelUpdateScope(session.user.id);
          }
        });
        authUnsubscribe = () => subscription.unsubscribe();
      } catch {
        // Ignore if Supabase client is not configured
      }
    }

    // Cold reload: resume any relay that was active when the page was last killed.
    const tryReconnect = () => {
      try {
        const saved = localStorage.getItem('activeRelay');
        if (!saved) return;
        const { sessionId } = JSON.parse(saved) as { sessionId: string };
        // Skip if a relay is already running (avoids double reconnect)
        if (sessionId && useChatStore.getState().relay.status !== 'running') {
          reconnectRelay(sessionId).catch(console.error);
        }
      } catch { /* invalid localStorage data — ignore */ }
    };

    tryReconnect();

    // Warm resume: iOS Safari keeps the page alive but freezes JS.
    // When the user returns, visibilitychange fires — reconnect if needed.
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') tryReconnect();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      active = false;
      authUnsubscribe?.();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  return (
    <div
      className="fixed inset-0 flex bg-white dark:bg-gray-900 text-gray-900 dark:text-gray-100 overflow-hidden"
      style={{
        paddingTop: 'var(--safe-inset-top)',
        paddingBottom: 'var(--safe-inset-bottom)',
        paddingLeft: 'var(--safe-inset-left)',
        paddingRight: 'var(--safe-inset-right)',
      }}
    >
      {/* Mobile backdrop — tapping it closes the sidebar */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 bg-black/30 z-30 md:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      <Sidebar />

      <div className="flex-1 flex flex-col min-w-0">
        <StatusBar />
        <ChatArea />
        <ChatInput />
      </div>

      <SettingsDrawer />
      <InsufficientCreditsModal />
      <ModelUpdateModal
        open={modelUpdateScope !== null}
        onConfirm={handleConfirmModelUpdate}
        onDismiss={handleDismissModelUpdate}
      />
    </div>
  );
}
