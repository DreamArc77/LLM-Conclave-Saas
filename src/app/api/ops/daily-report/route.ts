import {
  buildFeishuCardPayload,
  buildPlainTextReport,
  collectDailyOpsReport,
  getYesterdayDateCst,
  runAndSendDailyReport,
} from '@/lib/ops/daily-report';

export const dynamic = 'force-dynamic';

function isAuthorized(req: Request): { ok: boolean; status?: number; error?: string } {
  const secret = process.env.HEALTH_CHECK_SECRET;
  if (!secret) {
    return { ok: false, status: 503, error: 'HEALTH_CHECK_SECRET not configured' };
  }
  const provided =
    req.headers.get('x-health-secret') ?? new URL(req.url).searchParams.get('secret');
  if (provided !== secret) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }
  return { ok: true };
}

/**
 * GET /api/ops/daily-report
 * Protected by HEALTH_CHECK_SECRET (`x-health-secret` header or `?secret=`).
 *
 * Query params:
 * - `date=YYYY-MM-DD` (defaults to yesterday in UTC+8)
 * - `send=1` to deliver to Feishu (otherwise dry-run preview only)
 * - `force=1` to bypass same-day dedup lock when `send=1`
 */
export async function GET(req: Request): Promise<Response> {
  const auth = isAuthorized(req);
  if (!auth.ok) {
    return Response.json({ ok: false, error: auth.error }, { status: auth.status });
  }

  const sp = new URL(req.url).searchParams;
  const dateStr = sp.get('date') || getYesterdayDateCst();
  const shouldSend = sp.get('send') === '1' || sp.get('send') === 'true';
  const force = sp.get('force') === '1' || sp.get('force') === 'true';

  try {
    if (shouldSend) {
      const result = await runAndSendDailyReport({ dateStr, force });
      return Response.json(
        {
          ok: result.sent || Boolean(result.skipped),
          ...result,
          previewText: result.data ? buildPlainTextReport(result.data) : undefined,
        },
        { status: result.sent || result.skipped ? 200 : 502 }
      );
    }

    const data = await collectDailyOpsReport(dateStr);
    return Response.json({
      ok: true,
      dryRun: true,
      data,
      previewText: buildPlainTextReport(data),
      feishuCard: buildFeishuCardPayload(data),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ ok: false, error: message }, { status: 500 });
  }
}

/**
 * POST /api/ops/daily-report
 * Protected by HEALTH_CHECK_SECRET. Sends the daily ops report to Feishu immediately.
 * Optional JSON body: `{ date?: "YYYY-MM-DD", force?: boolean, dryRun?: boolean }`.
 */
export async function POST(req: Request): Promise<Response> {
  const auth = isAuthorized(req);
  if (!auth.ok) {
    return Response.json({ ok: false, error: auth.error }, { status: auth.status });
  }

  let body: { date?: string; force?: boolean; dryRun?: boolean } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    // Allow empty body
  }

  const sp = new URL(req.url).searchParams;
  const dateStr = body.date || sp.get('date') || getYesterdayDateCst();
  const force = Boolean(body.force ?? (sp.get('force') === '1' || sp.get('force') === 'true'));
  const dryRun = Boolean(body.dryRun ?? (sp.get('dryRun') === '1' || sp.get('dryRun') === 'true'));

  try {
    if (dryRun) {
      const data = await collectDailyOpsReport(dateStr);
      return Response.json({
        ok: true,
        dryRun: true,
        data,
        previewText: buildPlainTextReport(data),
        feishuCard: buildFeishuCardPayload(data),
      });
    }

    const result = await runAndSendDailyReport({ dateStr, force });
    return Response.json(
      {
        ok: result.sent || Boolean(result.skipped),
        ...result,
        previewText: result.data ? buildPlainTextReport(result.data) : undefined,
      },
      { status: result.sent || result.skipped ? 200 : 502 }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ ok: false, error: message }, { status: 500 });
  }
}
