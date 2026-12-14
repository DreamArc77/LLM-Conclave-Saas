import { createAdminClient } from '@/lib/supabase/server';
import { isSaas } from '@/lib/flags';
import { requireApiUser } from '@/lib/auth/api-auth';
import { generateReportMarkdown } from '@/lib/report/regenerate';
import {
  COMPACTION_RECORD_MARKER,
  decodeCompactionWatermark,
} from '@/lib/context/compaction-record';
import { COMPACTION_SUMMARY_LABEL, estimateMessagesTokens } from '@/lib/context/tokens';
import type { ConvMessage } from '@/lib/report/regenerate';
import type { Locale } from '@/i18n';

export const dynamic = 'force-dynamic';

const REPORT_USE_SUMMARY_THRESHOLD = 36000;

/**
 * POST /api/report/regenerate
 * Regenerates a report in the requested locale.
 *
 * Body (SaaS — server fetches messages):
 *   { sessionId: string, locale: Locale }
 *
 * Body (non-SaaS — client provides messages):
 *   { messages: ConvMessage[], query: string, locale: Locale }
 *
 * Response: { markdown: string, filename: string }
 */
export async function POST(request: Request): Promise<Response> {
  const auth = await requireApiUser();
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => ({}));
  const { locale = 'en', sessionId, messages, query } = body as {
    locale?: Locale;
    sessionId?: string;
    messages?: ConvMessage[];
    query?: string;
  };

  let fullContext: ConvMessage[];
  let originalQuery: string;

  if (sessionId) {
    // Fetch conversation messages from Supabase. In SaaS the user_id filter doubles
    // as the ownership check, so a logged-in user can never read another transcript.
    if (isSaas && !auth.userId) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const admin = createAdminClient();
    const baseQuery = admin
      .from('chat_messages')
      .select('id, role, content, display_name, model_id, timestamp, is_system')
      .eq('session_id', sessionId);
    const scopedQuery = isSaas && auth.userId
      ? baseQuery.eq('user_id', auth.userId)
      : baseQuery;
    const { data: rows } = await scopedQuery.order('timestamp', { ascending: true });

    const rawConv = (rows ?? []).filter((r) => !r.is_system);
    if (rawConv.length === 0) {
      return Response.json({ error: 'No messages found' }, { status: 404 });
    }

    originalQuery = (rawConv.find((m) => m.role === 'user')?.content as string) ?? '';
    const allConv: ConvMessage[] = rawConv.map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content as string,
      displayName: (m.display_name as string | null) ?? undefined,
    }));

    // If raw history is very long and a persisted rolling summary exists, prefer
    // `[summary + post-watermark turns]` so early discussion is preserved concisely.
    const compactRow = (rows ?? []).find(
      (r) => r.is_system && r.display_name === COMPACTION_RECORD_MARKER && r.content
    );
    if (compactRow && estimateMessagesTokens(allConv) > REPORT_USE_SUMMARY_THRESHOLD) {
      const meta = decodeCompactionWatermark(compactRow.model_id as string | null);
      let recentRows = rawConv;
      if (meta.throughId) {
        const idx = rawConv.findIndex((r) => r.id === meta.throughId);
        if (idx !== -1) recentRows = rawConv.slice(idx + 1);
      } else if (meta.untilTimestamp !== null) {
        recentRows = rawConv.filter((r) => Number(r.timestamp) > meta.untilTimestamp!);
      }
      fullContext = [
        { role: 'user', content: compactRow.content as string, displayName: COMPACTION_SUMMARY_LABEL },
        ...recentRows.map((m) => ({
          role: m.role as 'user' | 'assistant',
          content: m.content as string,
          displayName: (m.display_name as string | null) ?? undefined,
        })),
      ];
    } else {
      fullContext = allConv;
    }
  } else if (Array.isArray(messages) && typeof query === 'string') {
    // Non-SaaS: client provides messages directly
    if (isSaas) {
      return Response.json({ error: 'sessionId required in SaaS mode' }, { status: 400 });
    }
    fullContext = messages;
    originalQuery = query;
  } else {
    return Response.json({ error: 'Provide sessionId or messages+query' }, { status: 400 });
  }

  try {
    const markdown = await generateReportMarkdown(fullContext, originalQuery, locale);
    const dateStr = new Date().toISOString().slice(0, 10);
    return Response.json({ markdown, filename: `ai-council-${dateStr}.pdf` });
  } catch (err) {
    console.error('[report/regenerate] Failed:', err);
    return Response.json(
      { error: err instanceof Error ? err.message : 'Failed to regenerate report' },
      { status: 500 },
    );
  }
}
