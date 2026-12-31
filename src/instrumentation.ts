/**
 * Next.js instrumentation hook — runs once per server process at startup.
 * Starts:
 * 1. Daily model-pipeline health check (see src/lib/health/pipeline-check.ts).
 * 2. Daily ops report Feishu scheduler (see src/lib/ops/daily-report.ts).
 * Only the Node.js runtime; route handlers are not touched (edge excluded).
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const [{ startPipelineScheduler }, { startDailyReportScheduler }] = await Promise.all([
    import('@/lib/health/pipeline-check'),
    import('@/lib/ops/daily-report'),
  ]);
  startPipelineScheduler();
  startDailyReportScheduler();
}
