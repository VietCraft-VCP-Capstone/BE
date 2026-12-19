const COUNTED = new Set(['scored', 'seller_missing']);
const round2 = (n: number) => Math.round(n * 100) / 100;
const PRIOR_VIEWS = 30;

const MIN_VIEWED_PRODUCTS = 3;

export function cartRate(items: { views_30d: number; carts_30d?: number }[]): number | null {
    if (items.filter(i => i.views_30d > 0).length < MIN_VIEWED_PRODUCTS) return null;
    const views = items.reduce((s, i) => s + i.views_30d, 0);
    return items.reduce((s, i) => s + (i.carts_30d ?? 0), 0) / views;
}

export function topRecommendation<T extends { primary?: boolean }>(recs: T[]): T | null {
    return recs.find(r => r.primary !== false) ?? recs[0] ?? null;
}

function weakInterest(sales: { views_30d: number; carts_30d?: number }, base: number | null): number {
    if (!base) return 0;
    const smoothed = ((sales.carts_30d ?? 0) + PRIOR_VIEWS * base) / (sales.views_30d + PRIOR_VIEWS);
    return Math.min(1, Math.max(0, 1 - smoothed / base));
}

export function priorityOf(
    todos: { field?: string; impact?: number }[],
    factors: { weight?: number; state?: string }[],
    sales: { views_30d: number; carts_30d?: number },
    score: number | null = null,
    baseCartRate: number | null = null,
): number {
    const imageGain = Math.max(0, ...todos.filter(t => t.field === 'images').map(t => t.impact ?? 0));
    const rest = todos.filter(t => t.field !== 'images').reduce((sum, t) => sum + (t.impact ?? 0), 0);
    const raw = imageGain + rest;
    const budget = factors.filter(f => COUNTED.has(f.state ?? '')).reduce((sum, f) => sum + (f.weight ?? 0), 0);
    const scaled = budget > 0 ? (raw * 100) / budget : raw;
    const gain = score === null ? scaled : Math.min(scaled, Math.max(0, 100 - score));
    return round2(gain * (1 + sales.views_30d / 30) * (1 + weakInterest(sales, baseCartRate)));
}
