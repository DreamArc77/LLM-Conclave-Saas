export interface FxRates {
  CNY: number;
  JPY: number;
}

/** Conservative fallback used only if both free FX providers time out. */
export const FALLBACK_FX_RATES: FxRates = {
  CNY: 6.7,
  JPY: 160,
};

const CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
let cached: { rates: FxRates; fetchedAt: number } | null = null;

function isValidRate(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}

async function fetchFromErApi(): Promise<FxRates | null> {
  const res = await fetch('https://open.er-api.com/v6/latest/USD', {
    next: { revalidate: 43200 },
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) return null;
  const json = (await res.json()) as { rates?: { CNY?: unknown; JPY?: unknown } };
  const cny = json?.rates?.CNY;
  const jpy = json?.rates?.JPY;
  if (isValidRate(cny, 4, 12) && isValidRate(jpy, 80, 250)) {
    return { CNY: cny, JPY: jpy };
  }
  return null;
}

async function fetchFromFrankfurter(): Promise<FxRates | null> {
  const res = await fetch('https://api.frankfurter.app/latest?from=USD&to=CNY,JPY', {
    next: { revalidate: 43200 },
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) return null;
  const json = (await res.json()) as { rates?: { CNY?: unknown; JPY?: unknown } };
  const cny = json?.rates?.CNY;
  const jpy = json?.rates?.JPY;
  if (isValidRate(cny, 4, 12) && isValidRate(jpy, 80, 250)) {
    return { CNY: cny, JPY: jpy };
  }
  return null;
}

/**
 * Fetches live USD -> CNY / JPY exchange rates with 12h caching and
 * automatic provider fallback. Never throws.
 */
export async function getLiveFxRates(): Promise<FxRates> {
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.rates;
  }

  for (const provider of [fetchFromErApi, fetchFromFrankfurter]) {
    try {
      const rates = await provider();
      if (rates) {
        cached = { rates, fetchedAt: Date.now() };
        return rates;
      }
    } catch {
      // Try next provider or fallback.
    }
  }

  return cached?.rates ?? FALLBACK_FX_RATES;
}
