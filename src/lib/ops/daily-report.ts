import type Stripe from 'stripe';
import { findSubscriptionPlan } from '@/config/credit-packages';
import { isSaas } from '@/lib/flags';
import { logger } from '@/lib/logger';
import { getStripe } from '@/lib/stripe';
import { createAdminClient } from '@/lib/supabase/server';

/**
 * Automated Daily Operations Report for Feishu / Lark (with fallback to other webhooks).
 *
 * Schedule: runs automatically once per day at `DAILY_REPORT_HOUR_CST` (default 09:00 UTC+8),
 * summarizing the previous complete Beijing calendar day (00:00–24:00 UTC+8) with
 * day-over-day comparison, live MRR/membership snapshot, Stripe checkout funnel,
 * persisted token/cache telemetry, and OpenRouter real balance/spend monitoring.
 *
 * Idempotency: backed by `public.daily_ops_reports` so restarts, redeploys, or
 * multi-replica rollouts never send duplicate daily reports and never miss a day.
 */

const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const TICK_INTERVAL_MS = 5 * 60 * 1000;
const STARTUP_CHECK_DELAY_MS = 120 * 1000;
const STALE_LOCK_MS = 10 * 60 * 1000;
const MAX_DAILY_ATTEMPTS = 3;
const LOW_BALANCE_WARN_USD = 15;
const LOW_BALANCE_CRITICAL_USD = 5;

export interface DailyReportWindow {
  reportDate: string; // YYYY-MM-DD (UTC+8)
  startIso: string;
  endIso: string;
  prevStartIso: string;
  startSec: number;
  endSec: number;
  prevStartSec: number;
}

export interface DbSnapshot {
  users: {
    new_users: number;
    prev_new_users: number;
    total_users: number;
    dau: number;
    prev_dau: number;
    new_users_activated: number;
  };
  sessions: {
    new_sessions: number;
    prev_new_sessions: number;
    new_sessions_agent: number;
    total_sessions: number;
    relay_runs: number;
    prev_relay_runs: number;
    credits_net_spent: number;
    db_purchases: number;
  };
  usage: {
    calls: number;
    prev_calls: number;
    input_tokens: number;
    output_tokens: number;
    cached_tokens: number;
    cache_write_tokens: number;
    prev_total_tokens: number;
    estimated_cost_usd: number;
    prev_estimated_cost_usd: number;
    error_calls: number;
    truncated_calls: number;
    top_models: Array<{
      model_id: string;
      display_name: string;
      calls: number;
      total_tokens: number;
      cost_usd: number;
    }>;
  };
  chat_fallback: {
    assistant_msgs: number;
    user_msgs: number;
    est_tokens: number;
  };
  membership: {
    active_paid: number;
    active_lite: number;
    active_pro: number;
    active_max: number;
    active_auto_renew: number;
    past_due: number;
    free_exhausted_today: number;
    paid_low_quota: number;
  };
}

export interface StripeDailyMetrics {
  available: boolean;
  error?: string;
  checkoutSessionsTotal: number;
  checkoutUniqueUsers: number;
  checkoutPaidOrders: number;
  checkoutPaidUsd: number;
  renewalPaidOrders: number;
  renewalPaidUsd: number;
  totalPaidOrders: number;
  totalRevenueUsd: number;
  prevTotalPaidOrders: number;
  prevTotalRevenueUsd: number;
  orderSummaries: string[];
  newSubscriptions: number;
  canceledSubscriptions: number;
  activeAutoRenewSubs: number;
  cancelingAutoRenewSubs: number;
  mrrUsd: number;
}

export interface OpenRouterDailyMetrics {
  available: boolean;
  error?: string;
  usageDailyUsd: number | null;
  usageWeeklyUsd: number | null;
  usageMonthlyUsd: number | null;
  totalUsageUsd: number | null;
  remainingBalanceUsd: number | null;
  balanceSource: 'account_credits' | 'key_limit' | null;
}

export interface DailyOpsReportData {
  window: DailyReportWindow;
  generatedAt: string;
  db: DbSnapshot;
  stripe: StripeDailyMetrics;
  openrouter: OpenRouterDailyMetrics;
}

// ---------------------------------------------------------------------------
// Beijing (UTC+8) date window helpers
// ---------------------------------------------------------------------------

function formatDateYmdUtc(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function getCstHour(nowMs: number = Date.now()): number {
  return new Date(nowMs + CST_OFFSET_MS).getUTCHours();
}

export function getYesterdayDateCst(nowMs: number = Date.now()): string {
  return formatDateYmdUtc(nowMs + CST_OFFSET_MS - DAY_MS);
}

export function getCstDayWindow(dateStr: string): DailyReportWindow {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`Invalid report date format (expected YYYY-MM-DD): ${dateStr}`);
  }
  const startMs = Date.parse(`${dateStr}T00:00:00+08:00`);
  if (!Number.isFinite(startMs)) {
    throw new Error(`Invalid report date: ${dateStr}`);
  }
  const endMs = startMs + DAY_MS;
  const prevStartMs = startMs - DAY_MS;
  return {
    reportDate: dateStr,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    prevStartIso: new Date(prevStartMs).toISOString(),
    startSec: Math.floor(startMs / 1000),
    endSec: Math.floor(endMs / 1000),
    prevStartSec: Math.floor(prevStartMs / 1000),
  };
}

function getTargetReportHourCst(): number {
  const raw = process.env.DAILY_REPORT_HOUR_CST;
  if (!raw) return 9;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 23) return 9;
  return parsed;
}

// ---------------------------------------------------------------------------
// Data Collectors
// ---------------------------------------------------------------------------

async function fetchDbSnapshot(window: DailyReportWindow): Promise<DbSnapshot> {
  const admin = createAdminClient();
  const { data, error } = await admin.rpc('get_daily_ops_snapshot', {
    p_start: window.startIso,
    p_end: window.endIso,
    p_prev_start: window.prevStartIso,
  });

  if (error || !data) {
    throw new Error(`get_daily_ops_snapshot failed: ${error?.message ?? 'empty result'}`);
  }

  return data as DbSnapshot;
}

function resolveCheckoutSessionUsd(session: Stripe.Checkout.Session): number {
  if (session.currency?.toLowerCase() === 'usd' && typeof session.amount_total === 'number') {
    return session.amount_total / 100;
  }
  const planId = session.metadata?.planId;
  const plan = findSubscriptionPlan(planId);
  if (plan) return plan.priceUsd;

  const conv = (session as unknown as { currency_conversion?: { amount_total?: number } }).currency_conversion;
  if (conv && typeof conv.amount_total === 'number') {
    return conv.amount_total / 100;
  }
  if (typeof session.amount_total === 'number') {
    return session.amount_total / 100;
  }
  return 0;
}

function formatPlanLabel(planId: string | undefined): string {
  const plan = findSubscriptionPlan(planId);
  if (!plan) return planId || 'Plan';
  const tier = plan.tier.charAt(0).toUpperCase() + plan.tier.slice(1);
  return `${tier} ${plan.interval === 'yearly' ? '年付' : '月付'}`;
}

async function fetchStripeDailyMetrics(window: DailyReportWindow): Promise<StripeDailyMetrics> {
  const empty: StripeDailyMetrics = {
    available: false,
    checkoutSessionsTotal: 0,
    checkoutUniqueUsers: 0,
    checkoutPaidOrders: 0,
    checkoutPaidUsd: 0,
    renewalPaidOrders: 0,
    renewalPaidUsd: 0,
    totalPaidOrders: 0,
    totalRevenueUsd: 0,
    prevTotalPaidOrders: 0,
    prevTotalRevenueUsd: 0,
    orderSummaries: [],
    newSubscriptions: 0,
    canceledSubscriptions: 0,
    activeAutoRenewSubs: 0,
    cancelingAutoRenewSubs: 0,
    mrrUsd: 0,
  };

  if (!process.env.STRIPE_SECRET_KEY) {
    return { ...empty, error: 'STRIPE_SECRET_KEY 未配置' };
  }

  try {
    const stripe = getStripe();

    const [
      curSessions,
      prevSessions,
      curInvoices,
      prevInvoices,
      newSubs,
      activeSubs,
      trialingSubs,
      canceledSubs,
    ] = await Promise.all([
      stripe.checkout.sessions.list({
        created: { gte: window.startSec, lt: window.endSec },
        limit: 100,
      }),
      stripe.checkout.sessions.list({
        created: { gte: window.prevStartSec, lt: window.startSec },
        limit: 100,
      }),
      stripe.invoices.list({
        created: { gte: window.startSec, lt: window.endSec },
        status: 'paid',
        limit: 100,
      }),
      stripe.invoices.list({
        created: { gte: window.prevStartSec, lt: window.startSec },
        status: 'paid',
        limit: 100,
      }),
      stripe.subscriptions.list({
        status: 'all',
        created: { gte: window.startSec, lt: window.endSec },
        limit: 100,
      }),
      stripe.subscriptions.list({ status: 'active', limit: 100 }),
      stripe.subscriptions.list({ status: 'trialing', limit: 100 }),
      stripe.subscriptions.list({ status: 'canceled', limit: 50 }),
    ]);

    const uniqueBuyerKeys = new Set<string>();
    let checkoutPaidOrders = 0;
    let checkoutPaidUsd = 0;
    const orderSummaries: string[] = [];

    for (const s of curSessions.data) {
      const buyerKey =
        s.metadata?.userId || s.customer_details?.email || s.customer_email || s.id;
      uniqueBuyerKeys.add(buyerKey);
      if (s.payment_status === 'paid') {
        checkoutPaidOrders += 1;
        const usd = resolveCheckoutSessionUsd(s);
        checkoutPaidUsd += usd;
        orderSummaries.push(`${formatPlanLabel(s.metadata?.planId)} $${usd.toFixed(2)}`);
      }
    }

    let renewalPaidOrders = 0;
    let renewalPaidUsd = 0;
    for (const inv of curInvoices.data) {
      if (inv.billing_reason === 'subscription_cycle' && inv.amount_paid > 0) {
        renewalPaidOrders += 1;
        const usd = inv.amount_paid / 100;
        renewalPaidUsd += usd;
        orderSummaries.push(`续费 $${usd.toFixed(2)}`);
      }
    }

    let prevTotalPaidOrders = 0;
    let prevTotalRevenueUsd = 0;
    for (const s of prevSessions.data) {
      if (s.payment_status === 'paid') {
        prevTotalPaidOrders += 1;
        prevTotalRevenueUsd += resolveCheckoutSessionUsd(s);
      }
    }
    for (const inv of prevInvoices.data) {
      if (inv.billing_reason === 'subscription_cycle' && inv.amount_paid > 0) {
        prevTotalPaidOrders += 1;
        prevTotalRevenueUsd += inv.amount_paid / 100;
      }
    }

    const newSubscriptions = newSubs.data.filter(
      (sub) => sub.status !== 'incomplete_expired'
    ).length;

    const canceledSubscriptions = canceledSubs.data.filter(
      (sub) =>
        typeof sub.canceled_at === 'number' &&
        sub.canceled_at >= window.startSec &&
        sub.canceled_at < window.endSec
    ).length;

    let activeAutoRenewSubs = 0;
    let cancelingAutoRenewSubs = 0;
    let mrrUsd = 0;
    const seenSubIds = new Set<string>();
    for (const sub of [...activeSubs.data, ...trialingSubs.data]) {
      if (seenSubIds.has(sub.id)) continue;
      seenSubIds.add(sub.id);
      if (sub.cancel_at_period_end) {
        cancelingAutoRenewSubs += 1;
        continue;
      }
      activeAutoRenewSubs += 1;
      for (const item of sub.items.data) {
        const unit = item.price?.unit_amount ?? 0;
        const qty = item.quantity ?? 1;
        const interval = item.price?.recurring?.interval;
        if (unit > 0) {
          const usd = (unit * qty) / 100;
          mrrUsd += interval === 'year' ? usd / 12 : usd;
        }
      }
    }

    return {
      available: true,
      checkoutSessionsTotal: curSessions.data.length,
      checkoutUniqueUsers: uniqueBuyerKeys.size,
      checkoutPaidOrders,
      checkoutPaidUsd: round2(checkoutPaidUsd),
      renewalPaidOrders,
      renewalPaidUsd: round2(renewalPaidUsd),
      totalPaidOrders: checkoutPaidOrders + renewalPaidOrders,
      totalRevenueUsd: round2(checkoutPaidUsd + renewalPaidUsd),
      prevTotalPaidOrders,
      prevTotalRevenueUsd: round2(prevTotalRevenueUsd),
      orderSummaries: orderSummaries.slice(0, 6),
      newSubscriptions,
      canceledSubscriptions,
      activeAutoRenewSubs,
      cancelingAutoRenewSubs,
      mrrUsd: round2(mrrUsd),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn('[DailyReport] Stripe metrics fetch failed:', msg);
    return { ...empty, error: msg.slice(0, 160) };
  }
}

async function fetchOpenRouterDailyMetrics(): Promise<OpenRouterDailyMetrics> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    return {
      available: false,
      error: 'OPENROUTER_API_KEY 未配置',
      usageDailyUsd: null,
      usageWeeklyUsd: null,
      usageMonthlyUsd: null,
      totalUsageUsd: null,
      remainingBalanceUsd: null,
      balanceSource: null,
    };
  }

  try {
    const headers = { Authorization: `Bearer ${apiKey}` };
    const [keyRes, creditsRes] = await Promise.all([
      fetch('https://openrouter.ai/api/v1/key', {
        headers,
        signal: AbortSignal.timeout(10_000),
      }),
      fetch('https://openrouter.ai/api/v1/credits', {
        headers,
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null),
    ]);

    let usageDailyUsd: number | null = null;
    let usageWeeklyUsd: number | null = null;
    let usageMonthlyUsd: number | null = null;
    let totalUsageUsd: number | null = null;
    let remainingBalanceUsd: number | null = null;
    let balanceSource: 'account_credits' | 'key_limit' | null = null;

    if (keyRes.ok) {
      const keyJson = (await keyRes.json()) as {
        data?: {
          usage?: number;
          usage_daily?: number;
          usage_weekly?: number;
          usage_monthly?: number;
          limit_remaining?: number | null;
        };
      };
      const d = keyJson.data;
      if (d) {
        if (typeof d.usage_daily === 'number') usageDailyUsd = round4(d.usage_daily);
        if (typeof d.usage_weekly === 'number') usageWeeklyUsd = round4(d.usage_weekly);
        if (typeof d.usage_monthly === 'number') usageMonthlyUsd = round4(d.usage_monthly);
        if (typeof d.usage === 'number') totalUsageUsd = round4(d.usage);
        if (typeof d.limit_remaining === 'number') {
          remainingBalanceUsd = round2(d.limit_remaining);
          balanceSource = 'key_limit';
        }
      }
    }

    if (creditsRes && creditsRes.ok) {
      const credJson = (await creditsRes.json()) as {
        data?: { total_credits?: number; total_usage?: number };
        total_credits?: number;
        total_usage?: number;
      };
      const totalCredits = credJson.data?.total_credits ?? credJson.total_credits;
      const totalUsage = credJson.data?.total_usage ?? credJson.total_usage;
      if (typeof totalCredits === 'number' && typeof totalUsage === 'number') {
        remainingBalanceUsd = round2(Math.max(0, totalCredits - totalUsage));
        balanceSource = 'account_credits';
      }
    }

    return {
      available: keyRes.ok || Boolean(creditsRes?.ok),
      usageDailyUsd,
      usageWeeklyUsd,
      usageMonthlyUsd,
      totalUsageUsd,
      remainingBalanceUsd,
      balanceSource,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn('[DailyReport] OpenRouter metrics fetch failed:', msg);
    return {
      available: false,
      error: msg.slice(0, 160),
      usageDailyUsd: null,
      usageWeeklyUsd: null,
      usageMonthlyUsd: null,
      totalUsageUsd: null,
      remainingBalanceUsd: null,
      balanceSource: null,
    };
  }
}

export async function collectDailyOpsReport(
  dateStr: string = getYesterdayDateCst()
): Promise<DailyOpsReportData> {
  const window = getCstDayWindow(dateStr);
  const [db, stripe, openrouter] = await Promise.all([
    fetchDbSnapshot(window),
    fetchStripeDailyMetrics(window),
    fetchOpenRouterDailyMetrics(),
  ]);

  return {
    window,
    generatedAt: new Date().toISOString(),
    db,
    stripe,
    openrouter,
  };
}

// ---------------------------------------------------------------------------
// Formatting Helpers & Feishu Card / Plain-Text Renderers
// ---------------------------------------------------------------------------

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatDelta(cur: number, prev: number): string {
  const diff = cur - prev;
  if (prev === 0 && cur === 0) return '持平';
  if (prev === 0) return `+${cur}（前日 0）`;
  const pct = Math.round((diff / prev) * 100);
  const sign = diff > 0 ? '+' : '';
  return `${sign}${diff} (${sign}${pct}%)`;
}

function formatMoneyDelta(cur: number, prev: number): string {
  const diff = round2(cur - prev);
  if (prev === 0 && cur === 0) return '前日 $0.00';
  const sign = diff >= 0 ? '+' : '-';
  return `环比 ${sign}$${Math.abs(diff).toFixed(2)}（前日 $${prev.toFixed(2)}）`;
}

function buildAlertLines(data: DailyOpsReportData): string[] {
  const alerts: string[] = [];
  const bal = data.openrouter.remainingBalanceUsd;
  if (bal !== null && bal < LOW_BALANCE_CRITICAL_USD) {
    alerts.push(`🔴 **OpenRouter 余额告急**：仅剩 **$${bal.toFixed(2)}**，请立即充值避免线上 402 中断！`);
  } else if (bal !== null && bal < LOW_BALANCE_WARN_USD) {
    alerts.push(`🟠 **OpenRouter 余额偏低**：当前剩余 **$${bal.toFixed(2)}**，建议尽快补充余额。`);
  }
  if (data.db.membership.past_due > 0) {
    alerts.push(`🟠 **订阅扣款异常**：当前有 **${data.db.membership.past_due}** 位用户处于 \`past_due\` 状态。`);
  }
  if (data.db.usage.error_calls > 0) {
    alerts.push(`⚠️ **上游模型报错**：昨日出现 **${data.db.usage.error_calls}** 次单模型调用失败（已软隔离未中断讨论）。`);
  }
  return alerts;
}

function buildReportSections(data: DailyOpsReportData) {
  const { db, stripe, openrouter } = data;
  const alerts = buildAlertLines(data);

  // Section 1: Users & Topics
  const actRate =
    db.users.new_users > 0
      ? `${Math.round((db.users.new_users_activated / db.users.new_users) * 100)}%`
      : '—';
  const agentTag =
    db.sessions.new_sessions_agent > 0 ? `，含 Agent ${db.sessions.new_sessions_agent}` : '';

  const userLines = [
    `• **新增用户**：**${db.users.new_users}** 人（${formatDelta(db.users.new_users, db.users.prev_new_users)} · 累计 ${db.users.total_users}）`,
    `• **日活 DAU**：**${db.users.dau}** 人（${formatDelta(db.users.dau, db.users.prev_dau)} · 新客当日激活 ${db.users.new_users_activated}/${db.users.new_users}，${actRate}）`,
    `• **新增话题**：**${db.sessions.new_sessions}** 个（${formatDelta(db.sessions.new_sessions, db.sessions.prev_new_sessions)}${agentTag} · 累计 ${db.sessions.total_sessions}）`,
    `• **发起讨论**：**${db.sessions.relay_runs}** 次（${formatDelta(db.sessions.relay_runs, db.sessions.prev_relay_runs)} · 净消耗 ${db.sessions.credits_net_spent.toLocaleString('en-US')} credits）`,
  ];

  // Section 2: Revenue & Subscriptions
  const revenueLines: string[] = [];
  if (stripe.available) {
    const splitNote =
      stripe.totalPaidOrders > 0
        ? `（新购 ${stripe.checkoutPaidOrders} 单 / 续费 ${stripe.renewalPaidOrders} 单）`
        : '';
    revenueLines.push(
      `• **新增付费**：**${stripe.totalPaidOrders} 单 / $${stripe.totalRevenueUsd.toFixed(2)}**${splitNote} · ${formatMoneyDelta(stripe.totalRevenueUsd, stripe.prevTotalRevenueUsd)}`
    );
    if (stripe.orderSummaries.length > 0) {
      revenueLines.push(`• **订单明细**：${stripe.orderSummaries.join(' · ')}`);
    }
    const convRate =
      stripe.checkoutUniqueUsers > 0
        ? `${Math.round((stripe.checkoutPaidOrders / stripe.checkoutUniqueUsers) * 100)}%`
        : '—';
    revenueLines.push(
      `• **结账漏斗**：发起 ${stripe.checkoutSessionsTotal} 次（${stripe.checkoutUniqueUsers} 人）→ 成交 ${stripe.checkoutPaidOrders} 单（转化率 **${convRate}**）`
    );
    const cancelNote =
      stripe.canceledSubscriptions > 0 ? ` · 昨日取消 ${stripe.canceledSubscriptions}` : '';
    const cancelingSnap =
      stripe.cancelingAutoRenewSubs > 0 ? `，待到期取消 ${stripe.cancelingAutoRenewSubs}` : '';
    revenueLines.push(
      `• **订阅新增**：**+${stripe.newSubscriptions}**${cancelNote} · 在网自动续费 **${stripe.activeAutoRenewSubs}** 个（**MRR $${stripe.mrrUsd.toFixed(2)}/月**${cancelingSnap}）`
    );
  } else {
    revenueLines.push(
      `• **新增付费**：DB 记录 ${db.sessions.db_purchases} 笔（Stripe 查询暂不可用：${stripe.error ?? '未配置'}）`
    );
    revenueLines.push(
      `• **在网自动续费**：${db.membership.active_auto_renew} 个`
    );
  }
  revenueLines.push(
    `• **当前有效付费会员**：**${db.membership.active_paid}** 人（Lite ${db.membership.active_lite} · Pro ${db.membership.active_pro} · Max ${db.membership.active_max}）`
  );

  // Section 3: Tokens, Cache & API Cost
  const tokenLines: string[] = [];
  const totalTokens = Number(db.usage.input_tokens) + Number(db.usage.output_tokens);
  if (db.usage.calls > 0) {
    const cacheHitPct =
      Number(db.usage.input_tokens) > 0
        ? Math.round((Number(db.usage.cached_tokens) / Number(db.usage.input_tokens)) * 100)
        : 0;
    tokenLines.push(
      `• **Token 消耗**：**${formatCompactTokens(totalTokens)}**（输入 ${formatCompactTokens(Number(db.usage.input_tokens))} · 输出 ${formatCompactTokens(Number(db.usage.output_tokens))} · 缓存命中 ${formatCompactTokens(Number(db.usage.cached_tokens))} / **${cacheHitPct}%**）`
    );
    tokenLines.push(
      `• **模型调用**：**${db.usage.calls}** 次（${formatDelta(db.usage.calls, db.usage.prev_calls)} · 估算成本 **$${Number(db.usage.estimated_cost_usd).toFixed(3)}** · 截断 ${db.usage.truncated_calls} · 报错 ${db.usage.error_calls}）`
    );
    if (Array.isArray(db.usage.top_models) && db.usage.top_models.length > 0) {
      const topStr = db.usage.top_models
        .slice(0, 3)
        .map((m) => `${m.display_name} ${m.calls}次($${Number(m.cost_usd).toFixed(2)})`)
        .join(' · ');
      tokenLines.push(`• **热门模型**：${topStr}`);
    }
  } else if (db.chat_fallback.est_tokens > 0) {
    tokenLines.push(
      `• **Token 消耗**：约 **~${formatCompactTokens(Number(db.chat_fallback.est_tokens))}**（按 ${db.chat_fallback.assistant_msgs} 条回复估算；精确埋点已启用，明日展示输入/输出/缓存明细）`
    );
  } else {
    tokenLines.push('• **Token 消耗**：昨日无模型调用');
  }

  if (openrouter.available) {
    const parts: string[] = [];
    if (openrouter.usageDailyUsd !== null) parts.push(`今日(UTC) $${openrouter.usageDailyUsd.toFixed(2)}`);
    if (openrouter.usageWeeklyUsd !== null) parts.push(`本周 $${openrouter.usageWeeklyUsd.toFixed(2)}`);
    if (openrouter.usageMonthlyUsd !== null) parts.push(`本月 $${openrouter.usageMonthlyUsd.toFixed(2)}`);
    const balStr =
      openrouter.remainingBalanceUsd !== null
        ? ` · 剩余余额 **$${openrouter.remainingBalanceUsd.toFixed(2)}**`
        : '';
    tokenLines.push(`• **OpenRouter 实花**：${parts.join(' / ') || '已连接'}${balStr}`);
  }

  // Section 4: Actionable Ops & Conversion Signals
  const opsLines = [
    `• **待转化信号**：昨日用尽免费额度 **${db.membership.free_exhausted_today}** 人 · 付费低余量（≤15%）**${db.membership.paid_low_quota}** 人`,
  ];

  // Header template color
  let template: 'red' | 'orange' | 'green' | 'blue' = 'blue';
  if (
    (openrouter.remainingBalanceUsd !== null &&
      openrouter.remainingBalanceUsd < LOW_BALANCE_CRITICAL_USD) ||
    db.membership.past_due > 0 ||
    db.usage.error_calls >= 5
  ) {
    template = 'red';
  } else if (
    (openrouter.remainingBalanceUsd !== null &&
      openrouter.remainingBalanceUsd < LOW_BALANCE_WARN_USD) ||
    db.usage.error_calls > 0
  ) {
    template = 'orange';
  } else if (stripe.available && stripe.totalRevenueUsd > 0) {
    template = 'green';
  }

  return { alerts, userLines, revenueLines, tokenLines, opsLines, template };
}

export function buildFeishuCardPayload(data: DailyOpsReportData): Record<string, unknown> {
  const { alerts, userLines, revenueLines, tokenLines, opsLines, template } =
    buildReportSections(data);

  const elements: Array<Record<string, unknown>> = [];

  if (alerts.length > 0) {
    elements.push({
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `**🚨 运维提醒**\n${alerts.join('\n')}`,
      },
    });
    elements.push({ tag: 'hr' });
  }

  elements.push({
    tag: 'div',
    text: {
      tag: 'lark_md',
      content: `**👥 用户与活跃**\n${userLines.join('\n')}`,
    },
  });

  elements.push({ tag: 'hr' });

  elements.push({
    tag: 'div',
    text: {
      tag: 'lark_md',
      content: `**💰 付费与订阅**\n${revenueLines.join('\n')}`,
    },
  });

  elements.push({ tag: 'hr' });

  elements.push({
    tag: 'div',
    text: {
      tag: 'lark_md',
      content: `**⚡ Token 消耗与成本**\n${tokenLines.join('\n')}`,
    },
  });

  elements.push({ tag: 'hr' });

  elements.push({
    tag: 'div',
    text: {
      tag: 'lark_md',
      content: `**🎯 运营转化信号**\n${opsLines.join('\n')}`,
    },
  });

  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: `统计窗口：${data.window.reportDate} 00:00–24:00 (UTC+8) · llmconclave.com`,
      },
    ],
  });

  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template,
        title: {
          tag: 'plain_text',
          content: `📊 LLM Conclave 运营日报 · ${data.window.reportDate}`,
        },
      },
      elements,
    },
  };
}

export function buildPlainTextReport(data: DailyOpsReportData): string {
  const { alerts, userLines, revenueLines, tokenLines, opsLines } = buildReportSections(data);
  const stripMd = (s: string) => s.replace(/\*\*/g, '').replace(/`/g, '');

  const blocks: string[] = [
    `📊 LLM Conclave 运营日报 · ${data.window.reportDate}（UTC+8）`,
  ];
  if (alerts.length > 0) {
    blocks.push('', '🚨 运维提醒', ...alerts.map(stripMd));
  }
  blocks.push(
    '',
    '👥 用户与活跃',
    ...userLines.map(stripMd),
    '',
    '💰 付费与订阅',
    ...revenueLines.map(stripMd),
    '',
    '⚡ Token 消耗与成本',
    ...tokenLines.map(stripMd),
    '',
    '🎯 运营转化信号',
    ...opsLines.map(stripMd)
  );
  return blocks.join('\n');
}

// ---------------------------------------------------------------------------
// Webhook Delivery (Feishu Interactive Card with automatic text fallback)
// ---------------------------------------------------------------------------

function getWebhookHost(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

async function postJsonWebhook(
  url: string,
  payload: Record<string, unknown>,
  isFeishu: boolean
): Promise<{ ok: boolean; detail: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  const raw = await res.text().catch(() => '');
  if (!res.ok) {
    return { ok: false, detail: `HTTP ${res.status}: ${raw.slice(0, 200)}` };
  }
  if (isFeishu && raw) {
    try {
      const parsed = JSON.parse(raw) as { code?: number; StatusCode?: number; msg?: string };
      if (typeof parsed.code === 'number' && parsed.code !== 0) {
        return { ok: false, detail: `Feishu code=${parsed.code}: ${parsed.msg ?? raw.slice(0, 200)}` };
      }
      if (typeof parsed.StatusCode === 'number' && parsed.StatusCode !== 0) {
        return { ok: false, detail: `Feishu StatusCode=${parsed.StatusCode}: ${raw.slice(0, 200)}` };
      }
    } catch {
      // Non-JSON 200 response
    }
  }
  return { ok: true, detail: raw.slice(0, 120) };
}

export async function sendDailyReportWebhook(
  data: DailyOpsReportData
): Promise<{ ok: boolean; channel: string; detail: string }> {
  const url = process.env.DAILY_REPORT_WEBHOOK || process.env.PIPELINE_ALERT_WEBHOOK;
  if (!url) {
    return { ok: false, channel: 'none', detail: '未配置 DAILY_REPORT_WEBHOOK / PIPELINE_ALERT_WEBHOOK' };
  }

  const host = getWebhookHost(url);
  const plainText = buildPlainTextReport(data);

  try {
    if (host.includes('feishu.cn') || host.includes('larksuite')) {
      const cardRes = await postJsonWebhook(url, buildFeishuCardPayload(data), true);
      if (cardRes.ok) {
        return { ok: true, channel: 'feishu-card', detail: cardRes.detail };
      }
      logger.warn(`[DailyReport] Feishu card rejected (${cardRes.detail}), falling back to text`);
      const textRes = await postJsonWebhook(
        url,
        { msg_type: 'text', content: { text: plainText } },
        true
      );
      return { ok: textRes.ok, channel: 'feishu-text', detail: textRes.detail };
    }

    if (host.includes('dingtalk.com')) {
      const r = await postJsonWebhook(url, { msgtype: 'text', text: { content: plainText } }, false);
      return { ok: r.ok, channel: 'dingtalk', detail: r.detail };
    }
    if (host.includes('qyapi.weixin.qq.com')) {
      const r = await postJsonWebhook(url, { msgtype: 'text', text: { content: plainText } }, false);
      return { ok: r.ok, channel: 'wecom', detail: r.detail };
    }
    const r = await postJsonWebhook(url, { text: plainText }, false);
    return { ok: r.ok, channel: 'webhook', detail: r.detail };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, channel: 'webhook', detail: msg };
  }
}

// ---------------------------------------------------------------------------
// Idempotent Send Runner & Scheduler
// ---------------------------------------------------------------------------

async function tryClaimReportDate(reportDate: string, force: boolean): Promise<boolean> {
  const admin = createAdminClient();
  const nowIso = new Date().toISOString();

  if (force) {
    const { error } = await admin.from('daily_ops_reports').upsert(
      {
        report_date: reportDate,
        status: 'sending',
        error_message: null,
        updated_at: nowIso,
      },
      { onConflict: 'report_date' }
    );
    return !error;
  }

  // First try atomic insert-only claim (wins if no row exists yet).
  const { data: inserted, error: insertErr } = await admin
    .from('daily_ops_reports')
    .upsert(
      {
        report_date: reportDate,
        status: 'sending',
        attempts: 1,
        updated_at: nowIso,
      },
      { onConflict: 'report_date', ignoreDuplicates: true }
    )
    .select('report_date');

  if (!insertErr && inserted && inserted.length > 0) {
    return true;
  }

  // Row already exists — check whether it failed or got stuck in 'sending'.
  const { data: existing } = await admin
    .from('daily_ops_reports')
    .select('status, attempts, updated_at')
    .eq('report_date', reportDate)
    .maybeSingle();

  if (!existing) return false;
  if (existing.status === 'sent') return false;
  if ((existing.attempts ?? 1) >= MAX_DAILY_ATTEMPTS) return false;

  const updatedMs = existing.updated_at ? Date.parse(existing.updated_at) : 0;
  if (existing.status === 'sending' && Date.now() - updatedMs < STALE_LOCK_MS) {
    return false;
  }

  // Atomic CAS claim for retry
  const { data: claimed } = await admin
    .from('daily_ops_reports')
    .update({
      status: 'sending',
      attempts: (existing.attempts ?? 1) + 1,
      error_message: null,
      updated_at: nowIso,
    })
    .eq('report_date', reportDate)
    .eq('status', existing.status)
    .eq('updated_at', existing.updated_at)
    .select('report_date');

  return Boolean(claimed && claimed.length > 0);
}

async function markReportOutcome(params: {
  reportDate: string;
  ok: boolean;
  data?: DailyOpsReportData;
  errorMessage?: string;
}): Promise<void> {
  try {
    const admin = createAdminClient();
    const nowIso = new Date().toISOString();
    await admin
      .from('daily_ops_reports')
      .update({
        status: params.ok ? 'sent' : 'failed',
        ...(params.ok ? { sent_at: nowIso } : {}),
        ...(params.data ? { metrics: params.data } : {}),
        error_message: params.ok ? null : (params.errorMessage ?? 'unknown').slice(0, 500),
        updated_at: nowIso,
      })
      .eq('report_date', params.reportDate);
  } catch (err) {
    logger.warn('[DailyReport] Failed to update daily_ops_reports row:', err);
  }
}

export async function runAndSendDailyReport(options: {
  dateStr?: string;
  force?: boolean;
} = {}): Promise<{
  sent: boolean;
  skipped?: boolean;
  channel?: string;
  detail?: string;
  data?: DailyOpsReportData;
}> {
  const reportDate = options.dateStr || getYesterdayDateCst();
  const force = Boolean(options.force);

  const claimed = await tryClaimReportDate(reportDate, force);
  if (!claimed) {
    return { sent: false, skipped: true, detail: `${reportDate} 已发送或正在发送中` };
  }

  try {
    const data = await collectDailyOpsReport(reportDate);
    const delivery = await sendDailyReportWebhook(data);
    await markReportOutcome({
      reportDate,
      ok: delivery.ok,
      data,
      errorMessage: delivery.ok ? undefined : delivery.detail,
    });
    if (delivery.ok) {
      logger.info(`[DailyReport] 运营日报已推送 (${reportDate}, channel=${delivery.channel})`);
    } else {
      logger.error(`[DailyReport] 运营日报推送失败 (${reportDate}): ${delivery.detail}`);
    }
    return {
      sent: delivery.ok,
      channel: delivery.channel,
      detail: delivery.detail,
      data,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(`[DailyReport] 生成日报失败 (${reportDate}):`, err);
    await markReportOutcome({ reportDate, ok: false, errorMessage: msg });
    return { sent: false, detail: msg };
  }
}

let dailySchedulerStarted = false;

export function startDailyReportScheduler(): void {
  if (dailySchedulerStarted) return;
  if (!isSaas) {
    logger.info('[DailyReport] 非 SaaS 模式，每日运营日报未启动');
    return;
  }
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    logger.info('[DailyReport] 未配置 Supabase 管理密钥，每日运营日报未启动');
    return;
  }
  if (!process.env.DAILY_REPORT_WEBHOOK && !process.env.PIPELINE_ALERT_WEBHOOK) {
    logger.info('[DailyReport] 未配置飞书/告警 Webhook，每日运营日报未启动');
    return;
  }

  dailySchedulerStarted = true;
  const targetHour = getTargetReportHourCst();
  logger.info(`[DailyReport] 每日运营日报调度器已启动（每天 ${String(targetHour).padStart(2, '0')}:00 UTC+8 自动推送昨日数据）`);

  const tick = async () => {
    try {
      const hourCst = getCstHour();
      if (hourCst < targetHour) return;
      await runAndSendDailyReport();
    } catch (err) {
      logger.error('[DailyReport] 定时任务执行异常:', err);
    }
  };

  setTimeout(() => void tick(), STARTUP_CHECK_DELAY_MS);
  setInterval(() => void tick(), TICK_INTERVAL_MS);
}
