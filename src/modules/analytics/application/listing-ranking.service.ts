import mongoose from 'mongoose';
import { Category } from '../../category/infrastructure/models/category.model';
import { ListingHealthScore } from '../../product/infrastructure/models/listing-health-score.model';
import { Product } from '../../product/infrastructure/models/product.model';
import { ProductVariant } from '../../product/infrastructure/models/product-variant.model';
import { Wishlist } from '../../product/infrastructure/models/wishlist.model';
import { HEALTH_VERSION } from './listing-health.service';
import { buildMeta, insufficient, ok, Envelope } from './envelope';
import { EMPTY_SALES, SALES_WINDOW_DAYS, salesByProduct } from './listing-sales';
import { StaleCache } from './ttl-cache';
import {
    CategoryBench, RANK_METRICS, Rank, RankInsight, RankMetric, RankMetrics, median, rankOf, rankingInsights, rate,
} from './ranking-insights';

export interface RankingItem {
    product_id: string;
    title: string;
    thumbnail: string | null;
    category: string;
    score: number | null;
    status: string | null;
    metrics: RankMetrics;
    prev: { units: number; orders: number; revenue: number; views: number; cart_rate: number | null };
    market: Record<RankMetric, Rank | null>;
    insights: RankInsight[];
}

export interface ListingRanking {
    window_days: number;
    categories: { name: string; n_mine: number; n_market: number }[];
    items: RankingItem[];
}

const LIVE = { seed_ref: { $exists: false }, is_hidden: { $ne: true } };
// Sản phẩm toàn sàn dùng để so sánh chỉ tính hàng đang hiển thị công khai và đã duyệt.
const LIVE_MARKET = { ...LIVE, status: 'PUBLISHED', moderation_status: 'APPROVED' };
export const OTHER_CATEGORY = 'Khác';

export function resolveProductCategory(
    product: { categories?: string[]; category_ids?: unknown[] },
    catNameById: Map<string, string>,
): string {
    const named = product.categories?.[0]?.trim();
    if (named) return named;
    const firstId = product.category_ids?.[0];
    return (firstId ? catNameById.get(String(firstId)) : undefined) || OTHER_CATEGORY;
}

export function buildPeerClauses(
    cats: string[],
    catIdsByName: Map<string, mongoose.Types.ObjectId[]>,
): Record<string, unknown>[] {
    const namedCats = cats.filter(c => c !== OTHER_CATEGORY);
    const matchedCatIds = namedCats.flatMap(name => catIdsByName.get(name) ?? []);
    const clauses: Record<string, unknown>[] = [];
    if (namedCats.length) clauses.push({ categories: { $in: namedCats } });
    if (matchedCatIds.length) clauses.push({ category_ids: { $in: matchedCatIds } });
    if (cats.includes(OTHER_CATEGORY)) {
        clauses.push({
            $and: [
                { $or: [{ categories: { $exists: false } }, { categories: { $size: 0 } }, { categories: OTHER_CATEGORY }] },
                { $or: [{ category_ids: { $exists: false } }, { category_ids: { $size: 0 } }] },
            ],
        });
    }
    return clauses;
}

export function sortRankingCategories<T extends { name: string; n_mine: number }>(categories: T[]): T[] {
    return [...categories].sort((a, b) => {
        if (a.name === OTHER_CATEGORY && b.name !== OTHER_CATEGORY) return 1;
        if (b.name === OTHER_CATEGORY && a.name !== OTHER_CATEGORY) return -1;
        return b.n_mine - a.n_mine || a.name.localeCompare(b.name, 'vi');
    });
}

async function byId<T>(rows: Promise<({ _id: unknown } & T)[]>): Promise<Map<string, T>> {
    return new Map((await rows).map(r => [String(r._id), r]));
}

type RankingResult = { httpStatus: number; body: Envelope<ListingRanking> | Envelope<null> };
const RANKING_TTL_MS = 120_000;
const rankingCache = new StaleCache<RankingResult>(RANKING_TTL_MS);

export function cachedListingRanking(shopId: string): Promise<RankingResult> {
    return rankingCache.get(shopId, () => listingRanking(shopId));
}

export async function listingRanking(shopId: string): Promise<{ httpStatus: number; body: Envelope<ListingRanking> | Envelope<null> }> {
    const meta = (n = 0) => buildMeta({
        scope: 'shop', scope_id: mongoose.Types.ObjectId.isValid(shopId) ? shopId : null, database: 'vietcraft',
        collection: 'product_events', mode: 'live', attributed_to_live_shop: true, sample_size: n,
    });
    if (!mongoose.Types.ObjectId.isValid(shopId)) {
        return { httpStatus: 200, body: insufficient('Cần thiết lập gian hàng thật trước khi xem bảng xếp hạng.', meta()) };
    }

    const mine = await Product.find({ shop_id: shopId, ...LIVE }).select('_id title images categories category_ids product_type').lean();
    if (!mine.length) return { httpStatus: 200, body: insufficient('Shop chưa có sản phẩm nào để xếp hạng.', meta()) };

    const mineCatIds = mine.flatMap(p => (p.category_ids ?? []).slice(0, 1));
    const mineCatNames = [...new Set(mine.map(p => p.categories?.[0]?.trim()).filter((v): v is string => Boolean(v)))];
    const catDocs = (mineCatIds.length || mineCatNames.length)
        ? await Category.find({
            $or: [
                ...(mineCatIds.length ? [{ _id: { $in: mineCatIds } }] : []),
                ...(mineCatNames.length ? [{ name: { $in: mineCatNames } }] : []),
            ],
        }).select('_id name').lean()
        : [];
    const catNameById = new Map(catDocs.map(c => [String(c._id), c.name]));
    const catIdsByName = new Map<string, mongoose.Types.ObjectId[]>();
    for (const c of catDocs) {
        catIdsByName.set(c.name, [...(catIdsByName.get(c.name) ?? []), c._id]);
    }

    const categoryOf = (p: { categories?: string[]; category_ids?: unknown[] }) => resolveProductCategory(p, catNameById);

    const cats = [...new Set(mine.map(categoryOf))];
    const peerClauses = buildPeerClauses(cats, catIdsByName);

    const others = peerClauses.length
        ? await Product.find({ ...LIVE_MARKET, shop_id: { $ne: shopId }, $or: peerClauses }).select('_id categories category_ids').lean()
        : [];
    const market = [...mine, ...others];
    const ids = market.map(p => p._id);
    const mineIds = mine.map(p => p._id);

    const [sales, prevSales, likes, variants, scores] = await Promise.all([
        salesByProduct(ids),
        salesByProduct(mineIds, SALES_WINDOW_DAYS),
        byId<{ n: number }>(Wishlist.aggregate([
            { $match: { product_ids: { $in: ids } } },
            { $unwind: '$product_ids' },
            { $match: { product_ids: { $in: ids } } },
            { $group: { _id: '$product_ids', n: { $sum: 1 } } },
        ])),
        byId<{ price: number | null; stock: number }>(ProductVariant.aggregate([
            { $match: { product_id: { $in: ids }, is_active: { $ne: false } } },
            { $group: {
                _id: '$product_id',
                price: { $min: { $toDouble: '$retail_price' } },
                stock: { $sum: { $max: [0, { $ifNull: ['$stock_quantity', 0] }] } },
            } },
        ])),
        byId<{ score: number | null; status: string | null; blockers: unknown[] | null; warnings: { field?: string | null; message?: string }[] }>(ListingHealthScore.aggregate([
            { $match: { product_id: { $in: mineIds }, model_version: HEALTH_VERSION } },
            { $sort: { date: -1, computed_at: -1 } },
            { $group: { _id: '$product_id', score: { $first: '$score' }, status: { $first: '$status' }, blockers: { $first: '$blockers' }, warnings: { $first: '$warnings' } } },
        ])),
    ]);

    const metricsOf = (id: unknown): RankMetrics => {
        const s = sales.get(String(id)) ?? EMPTY_SALES;
        return {
            views: s.views_30d, carts: s.carts_30d, orders: s.orders_30d, units: s.units_30d, revenue: s.revenue_30d,
            likes: likes.get(String(id))?.n ?? 0,
            cart_rate: rate(s.carts_30d, s.views_30d), buy_rate: rate(s.orders_30d, s.views_30d),
            price: variants.get(String(id))?.price ?? null,
        };
    };

    const byCat = new Map<string, RankMetrics[]>();
    for (const p of market) byCat.set(categoryOf(p), [...(byCat.get(categoryOf(p)) ?? []), metricsOf(p._id)]);
    const bench = new Map<string, CategoryBench>([...byCat].map(([cat, ms]) => [cat, {
        median_views: median(ms.map(m => m.views).filter(v => v > 0)) ?? 0,
        median_buy_rate: median(ms.map(m => m.buy_rate).filter((v): v is number => v !== null)),
        median_checkout: median(ms.filter(m => m.carts >= 5).map(m => m.orders / m.carts)),
        median_price: median(ms.map(m => m.price).filter((v): v is number => v !== null && v > 0)),
    }]));

    const items: RankingItem[] = mine.map(p => {
        const cat = categoryOf(p);
        const m = metricsOf(p._id);
        const peers = byCat.get(cat) ?? [];
        const ranks = Object.fromEntries(RANK_METRICS.map(k => [k, rankOf(m[k], peers.map(x => x[k]))])) as Record<RankMetric, Rank | null>;
        return {
            product_id: String(p._id),
            title: p.title,
            thumbnail: p.images?.[0] ?? null,
            category: cat,
            score: scores.get(String(p._id))?.score ?? null,
            status: scores.get(String(p._id))?.status ?? null,
            metrics: m,
            prev: (({ units_30d, orders_30d, revenue_30d, views_30d, carts_30d }) => ({
                units: units_30d, orders: orders_30d, revenue: revenue_30d, views: views_30d, cart_rate: rate(carts_30d, views_30d),
            }))(prevSales.get(String(p._id)) ?? EMPTY_SALES),
            market: ranks,
            insights: rankingInsights(m, ranks, bench.get(cat)!, {
                category: cat,
                stock: p.product_type === 'READY_TO_SHIP' ? variants.get(String(p._id))?.stock ?? 0 : null,
                score: scores.get(String(p._id))?.score ?? null,
                status: scores.get(String(p._id))?.status ?? null,
                blockers: scores.get(String(p._id))?.blockers?.length ?? 0,
                titleIssue: scores.get(String(p._id))?.warnings?.find(t => t.field === 'title')?.message ?? null,
            }),
        };
    });

    const categories = sortRankingCategories(
        cats.map(name => ({
            name,
            n_mine: mine.filter(p => categoryOf(p) === name).length,
            n_market: byCat.get(name)?.length ?? 0,
        })),
    );
    return { httpStatus: 200, body: ok({ window_days: SALES_WINDOW_DAYS, categories, items }, meta(market.length)) };
}
