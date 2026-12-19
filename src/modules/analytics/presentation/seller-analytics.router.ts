import mongoose from 'mongoose';
import { Router, Response } from 'express';
import { authenticate, requireRole, AuthenticatedRequest } from '../../../app/middleware/auth.middleware';
import { AiGatewayService, AnalyticsViewer } from '../application/ai-gateway.service';
import { CompetitorTrackingService, TrackingError } from '../application/competitor-tracking.service';
import { SeasonalAnalyticsService } from '../application/seasonal-analytics.service';
import { Product } from '../../product/infrastructure/models/product.model';
import ProductsService from '../../product/application/product.service';
import { Tag } from '../../tags';
import { cacheService } from '../../../shared/services/cache.service';
import { ListingHealthService, HealthStatus } from '../application/listing-health.service';
import { healthSummary } from '../application/listing-health-summary.service';
import { searchInsights } from '../application/listing-search-gaps.service';
import { listingImpact, recordHealthAction } from '../application/listing-impact.service';
import { cachedListingRanking } from '../application/listing-ranking.service';
import { buildHealthDraft } from '../application/health-draft';
import { BodyResult, parseHealthFeedback } from '../application/health-feedback';
import { userRateLimit } from '../../../app/middleware/rate-limit.middleware';
import { writableShopId } from '../application/seasonal-access';
import { ideaReviewsBySavedIds, legacyForCamp, parseIdeaSnapshot, parseLinkProductBody, parsePlanRef, parseReviewBody, PlanRef, safeMapKey } from '../application/seasonal-plan';
import { Shop } from '../../product/infrastructure/models/shop.model';
import { SeasonalPlan } from '../infrastructure/models/seasonal-plan.model';

type Method = 'get' | 'post' | 'delete';

interface GatewayRoute {
    method: Method;
    path: string;
    ai: (params: Record<string, string>) => string;
    query?: string[];
    forwardShopIdBody?: boolean;
    parseBody?: (raw: unknown) => BodyResult<Record<string, unknown>>;
    timeoutMs?: number;
}

/**
  Chỉ chuyển tiếp ảnh: `images` (tối đa 6 ảnh cùng sản phẩm, các màu khác nhau) hoặc `image_base64` (1 ảnh,
  client cũ). Tổng base64 ≤ ~12MB để dưới giới hạn 15MB của express.json; AI kiểm tra lại là ảnh thật.
 */
function parseRecognizeImage(raw: unknown): BodyResult<Record<string, unknown>> {
    const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const images = Array.isArray(b.images) ? b.images : (typeof b.image_base64 === 'string' ? [b.image_base64] : []);
    if (images.length === 0 || images.length > 6 || images.some(x => typeof x !== 'string' || !x)) {
        return { invalid: 'images' };
    }
    if ((images as string[]).reduce((n, x) => n + x.length, 0) > 12_000_000) return { invalid: 'images' };
    const mime = typeof b.mime_type === 'string' ? b.mime_type.slice(0, 40) : undefined;
    return { body: { images, ...(mime ? { mime_type: mime } : {}) } };
}

const ROUTES: GatewayRoute[] = [
    { method: 'get', path: '/overview', ai: () => '/api/analytics/shop/overview', query: ['timeRange', 'to'] },
    { method: 'get', path: '/listings/:id/health', ai: p => `/api/analytics/listings/${p.id}/health`, timeoutMs: 45_000 },
    { method: 'get', path: '/listings/:id/timeseries', ai: p => `/api/analytics/listings/${p.id}/timeseries`, query: ['timeRange'] },
    { method: 'get', path: '/listings/:id/conversion', ai: p => `/api/analytics/listings/${p.id}/conversion`, timeoutMs: 45_000 },
    { method: 'post', path: '/listings/:id/health/whatif', ai: p => `/api/analytics/listings/${p.id}/health/whatif`, timeoutMs: 45_000 },
    { method: 'post', path: '/listings/:id/health/feedback', ai: p => `/api/analytics/listings/${p.id}/health/feedback`, parseBody: parseHealthFeedback },
    { method: 'get', path: '/alerts', ai: () => '/api/notifications/alerts', query: ['period'] },
    { method: 'get', path: '/money', ai: () => '/api/analytics/shop/money', query: ['timeRange', 'from_date', 'to_date'] },
    { method: 'get', path: '/money/advice', ai: () => '/api/analytics/shop/money/advice', query: ['timeRange', 'from_date', 'to_date'] },
    { method: 'get', path: '/competitors', ai: () => '/api/analytics/competitors', query: ['categoryId'] },
    { method: 'get', path: '/competitor-brief', ai: () => '/api/analytics/competitor-brief' },
    { method: 'get', path: '/shop-comparison', ai: () => '/api/analytics/shop-comparison' },
    { method: 'get', path: '/tag-gap', ai: () => '/api/analytics/tag-gap', query: ['categoryId'] },
    { method: 'get', path: '/pricing', ai: () => '/api/analytics/pricing', query: ['productType', 'price', 'productId'] },
    { method: 'get', path: '/competitor-tracking', ai: () => '/api/analytics/competitor-tracking' },
    { method: 'post', path: '/competitor-tracking', ai: () => '/api/analytics/competitor-tracking', forwardShopIdBody: true },
    { method: 'delete', path: '/competitor-tracking', ai: () => '/api/analytics/competitor-tracking', forwardShopIdBody: true },
    { method: 'delete', path: '/competitor-tracking/:shopId', ai: p => `/api/analytics/competitor-tracking/${p.shopId}`, forwardShopIdBody: true },
    // Dự báo (SRS 3.10)
    { method: 'get', path: '/forecast/seasonal', ai: () => '/api/analytics/forecast/seasonal', query: ['categoryId', 'category_slug', 'campaign_id', 'campaignId', 'keyword'] },
    // Gợi ý sản phẩm thông minh (F42)
    // timeoutMs cao hơn mặc định: lần gọi đầu tiên sau khi AI service khởi động lại phải fit TF-IDF ~45k dòng, có thể chậm hơn bình thường
    { method: 'get', path: '/product/smart-suggestion', ai: () => '/api/v1/product/smart-suggestion', query: ['categoryId', 'categoryName', 'productType', 'keywords', 'title', 'blankCost', 'targetMargin', 'material'], timeoutMs: 45_000 },
    { method: 'post', path: '/product/smart-suggestion', ai: () => '/api/v1/product/smart-suggestion', timeoutMs: 45_000 },
    // Nhận diện sản phẩm từ ảnh (F42): ảnh base64 do FE đã thu nhỏ
    { method: 'post', path: '/product/recognize-image', ai: () => '/api/v1/product/recognize-image', parseBody: parseRecognizeImage, timeoutMs: 45_000 },   // đọc ảnh có thể ~40s khi phải đổi model
];

const MAX_QUERY_LENGTH = 120;

function pickQuery(source: AuthenticatedRequest['query'], allowed: string[] = []): Record<string, string> | null {
    const picked: Record<string, string> = {};
    for (const key of allowed) {
        const value = source[key];
        if (value === undefined || value === '') continue;
        if (typeof value !== 'string' || value.length > MAX_QUERY_LENGTH) return null;
        picked[key] = value;
    }
    return picked;
}

// Toàn bộ nghiệp vụ Seasonal & Gemini AI Advisory đã được tách thành SeasonalAnalyticsService

async function viewerOrReply(req: AuthenticatedRequest, res: Response): Promise<AnalyticsViewer | null> {
    const viewer = await AiGatewayService.resolveViewer(req.user!);
    if (!viewer.analysed_shop_id) {
        res.status(409).json({ error: 'shop_required', message: 'Bạn cần thiết lập gian hàng trước khi xem phân tích.' });
        return null;
    }
    return viewer;
}

// Gian hàng thật: BE ghi follow của sàn, AI chỉ đọc lại khi GET /competitor-tracking.
async function replyLiveTracking(method: Method, userId: string, target: string, viewer: AnalyticsViewer, res: Response) {
    try {
        const data = method === 'post'
            ? await CompetitorTrackingService.track(userId, target)
            : await CompetitorTrackingService.untrack(userId, target);
        return res.json({ data, meta: CompetitorTrackingService.meta(viewer.live_shop_id, data.slots_used), error: null, viewer });
    } catch (error) {
        if (error instanceof TrackingError) return res.status(error.status).json(error.body);
        throw error;
    }
}

const router = Router();
router.use(authenticate, requireRole(['seller', 'admin']));

router.get('/context', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const [viewer, reachable] = await Promise.all([
            AiGatewayService.resolveViewer(req.user!),
            AiGatewayService.ping(),
        ]);
        return res.json({ data: { ...viewer, ai_reachable: reachable } });
    } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Không đọc được thông tin gian hàng.' });
    }
});

const SHOP_SEARCH_MAX = 60;

router.get('/competitor-tracking/categories', async (_req: AuthenticatedRequest, res: Response) => {
    try {
        return res.json({ data: await CompetitorTrackingService.rootCategories() });
    } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Lỗi khi đọc danh mục.' });
    }
});

router.get('/competitor-tracking/search', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
        const categoryId = typeof req.query.categoryId === 'string' ? req.query.categoryId : '';
        // Tìm theo tên, theo danh mục, hoặc cả hai; phải có ít nhất một.
        if (q.length > SHOP_SEARCH_MAX || (!q && !categoryId)) {
            return res.status(400).json({ error: 'invalid_param', field: 'q', expected: `1-${SHOP_SEARCH_MAX} ký tự` });
        }
        if (categoryId && !/^[a-f0-9]{24}$/i.test(categoryId)) {
            return res.status(400).json({ error: 'invalid_param', field: 'categoryId' });
        }
        const viewer = await viewerOrReply(req, res);
        if (!viewer) return;
        // Shop mẫu theo dõi bằng mã shp_* của dữ liệu mồi, không tìm trên sàn.
        if (viewer.demo) return res.json({ data: [], viewer });
        const data = await CompetitorTrackingService.searchShops(req.user!.id, q, categoryId || undefined);
        return res.json({ data, viewer });
    } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Lỗi khi tìm gian hàng.' });
    }
});

const HEALTH_STATUSES: HealthStatus[] = ['good', 'needs_improvement', 'poor'];

const HISTORY_DAYS = [30, 90];

router.get('/listings/:id/health/history', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const days = req.query.days === undefined ? 30 : Number(req.query.days);
        if (!HISTORY_DAYS.includes(days)) {
            return res.status(400).json({ error: 'invalid_param', field: 'days', expected: HISTORY_DAYS.join('|') });
        }

        const viewer = await viewerOrReply(req, res);
        if (!viewer) return;

        const { httpStatus, body } = await ListingHealthService.history(req.params.id, viewer.analysed_shop_id!, days);
        const payload = httpStatus < 400 ? { ...body, viewer } : body;
        return res.status(httpStatus).json(payload);
    } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Lỗi khi đọc lịch sử độ hoàn thiện trang sản phẩm.' });
    }
});

router.get('/listings/health', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const rawStatus = req.query.status;
        let statusFilter: HealthStatus | undefined;
        if (typeof rawStatus === 'string' && rawStatus !== '') {
            if (!HEALTH_STATUSES.includes(rawStatus as HealthStatus)) {
                return res.status(400).json({ error: 'invalid_param', field: 'status', expected: HEALTH_STATUSES.join('|') });
            }
            statusFilter = rawStatus as HealthStatus;
        }

        const viewer = await viewerOrReply(req, res);
        if (!viewer) return;

        cachedListingRanking(viewer.analysed_shop_id!).catch(() => undefined);
        const { httpStatus, body } = await ListingHealthService.list(viewer.analysed_shop_id!, statusFilter);
        const payload = httpStatus < 400 ? { ...body, viewer } : body;
        return res.status(httpStatus).json(payload);
    } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Lỗi khi đọc danh sách tối ưu sản phẩm.' });
    }
});

router.get('/listings/ranking', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const viewer = await viewerOrReply(req, res);
        if (!viewer) return;
        const { httpStatus, body } = await cachedListingRanking(viewer.analysed_shop_id!);
        return res.status(httpStatus).json({ ...body, viewer });
    } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Lỗi khi đọc bảng xếp hạng sản phẩm.' });
    }
});

router.get('/listings/:id/search-insights', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const viewer = await viewerOrReply(req, res);
        if (!viewer) return;
        const { httpStatus, body } = await searchInsights(req.params.id, viewer.analysed_shop_id!);
        return res.status(httpStatus).json(httpStatus < 400 ? { ...body, viewer } : body);
    } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Lỗi khi đọc từ khoá khách tìm.' });
    }
});

router.get('/listings/:id/impact', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const viewer = await viewerOrReply(req, res);
        if (!viewer) return;
        const { httpStatus, body } = await listingImpact(req.params.id, viewer.analysed_shop_id!);
        return res.status(httpStatus).json(httpStatus < 400 ? { ...body, viewer } : body);
    } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Lỗi khi đọc tác động thay đổi nội dung.' });
    }
});

router.post('/listings/:id/health/actions', userRateLimit(30, 60_000, 'Bạn thao tác quá nhiều lần, vui lòng đợi một phút rồi thử lại.'), async (req: AuthenticatedRequest, res: Response) => {
    try {
        const viewer = await viewerOrReply(req, res);
        if (!viewer) return;
        const { httpStatus, body } = await recordHealthAction(req.params.id, viewer.analysed_shop_id!, req.user!.id, req.body);
        return res.status(httpStatus).json(httpStatus < 400 ? { ...body, viewer } : body);
    } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Lỗi khi ghi nhận thao tác độ hoàn thiện trang sản phẩm.' });
    }
});

router.get('/listings/health/summary', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const days = req.query.days === undefined ? 30 : Number(req.query.days);
        if (!HISTORY_DAYS.includes(days)) {
            return res.status(400).json({ error: 'invalid_param', field: 'days', expected: HISTORY_DAYS.join('|') });
        }

        const viewer = await viewerOrReply(req, res);
        if (!viewer) return;

        const { httpStatus, body } = await healthSummary(viewer.analysed_shop_id!, days);
        return res.status(httpStatus).json({ ...body, viewer });
    } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Lỗi khi đọc độ hoàn thiện trang sản phẩm của shop.' });
    }
});

router.post('/listings/health/draft', userRateLimit(20, 60_000, 'Bạn thử quá nhiều lần, vui lòng đợi một phút rồi thử lại.'));
router.post('/listings/:id/health/whatif', userRateLimit(60, 60_000, 'Bạn thử quá nhiều lần, vui lòng đợi một phút rồi thử lại.'));
router.post('/listings/:id/health/feedback', userRateLimit(30, 60_000, 'Bạn gửi phản hồi quá nhiều lần, vui lòng đợi một phút rồi thử lại.'));
router.post('/listings/:id/attach-tag', userRateLimit(20, 60_000, 'Bạn gắn thẻ quá nhiều lần, vui lòng đợi một phút rồi thử lại.'));

router.post('/listings/health/draft', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const viewer = await viewerOrReply(req, res);
        if (!viewer) return;
        const draft = await buildHealthDraft(req.body, req.user!.id);
        if ('invalid' in draft) return res.status(400).json({ error: 'invalid_param', field: draft.invalid });
        const result = await AiGatewayService.call({
            method: 'POST', path: '/api/analytics/listings/health/draft', shopId: viewer.analysed_shop_id!, body: draft.body,
            timeoutMs: 45_000,
        });
        if (result.status === 401) return res.status(502).json({ error: 'ai_gateway_rejected' });
        const payload = result.status < 400 && result.body && typeof result.body === 'object'
            ? { ...result.body, viewer, skipped_images: draft.skipped ?? 0 }
            : result.body;
        return res.status(result.status).json(payload);
    } catch (error: any) {
        return res.status(500).json({ error: error?.message || 'Lỗi khi chấm thử bản nháp.' });
    }
});
// Mỗi lần nhận diện ảnh tốn hạn mức Gemini
router.get('/forecast/seasonal', userRateLimit(20, 60_000, 'Bạn tải trang mùa vụ quá nhiều lần, vui lòng đợi một phút rồi thử lại.'));
router.post('/product/recognize-image', userRateLimit(10, 60_000, 'Bạn nhận diện ảnh quá nhiều lần, vui lòng đợi một phút rồi thử lại.'));

const SAFE_KEY_REGEX = /^[^$\0\r\n]{1,200}$/;
const MAX_SAVED_IDEAS = 200;
const MAX_DRAFTS_OR_REVIEWS = 200;
const MAX_MILESTONES = 1000;

function isSafeKey(value: unknown, maxLen = 200): value is string {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen && SAFE_KEY_REGEX.test(value);
}

const toSafeMapKey = safeMapKey;

function replyDemoReadOnly(res: Response) {
    return res.status(403).json({
        success: false,
        error: 'demo_read_only',
        message: 'Bạn đang xem gian hàng mẫu nên không lưu được. Hãy mở gian hàng để lưu kế hoạch của riêng bạn.',
    });
}

async function attachTagToProducts(
    req: AuthenticatedRequest,
    res: Response,
    rawTag: unknown,
    rawIds: unknown[],
) {
    const viewer = await viewerOrReply(req, res);
    if (!viewer) return;
    const cleanTag = typeof rawTag === 'string' ? rawTag.trim() : '';
    if (!cleanTag || cleanTag.length > 64) {
        return res.status(400).json({ success: false, error: 'invalid_param', field: 'tag' });
    }
    const validIds = rawIds
        .slice(0, 100)
        .filter((id: unknown): id is string => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id))
        .map((id: string) => new mongoose.Types.ObjectId(id));
    if (validIds.length === 0) {
        return res.status(400).json({ success: false, error: 'invalid_param', field: 'product_ids' });
    }
    const writableId = writableShopId(viewer);
    if (!writableId) return replyDemoReadOnly(res);

    let tagDoc: { _id: mongoose.Types.ObjectId; name: string } | undefined;
    try {
        const resolved = await ProductsService.resolveProposedTags([cleanTag], req.user!.id);
        tagDoc = resolved.docs[0];
    } catch (e: any) {
        return res.status(400).json({ success: false, error: 'tag_rejected', message: e?.message || 'Thẻ không hợp lệ.' });
    }
    if (!tagDoc) return res.status(400).json({ success: false, error: 'invalid_param', field: 'tag' });
    const shopOid = new mongoose.Types.ObjectId(writableId);
    const needCountUpdate = await Product.countDocuments({
        _id: { $in: validIds },
        shop_id: shopOid,
        tag_ids: { $ne: tagDoc._id },
    });
    const result = await Product.updateMany(
        { _id: { $in: validIds }, shop_id: shopOid },
        { $addToSet: { tags: tagDoc.name, tag_ids: tagDoc._id }, $set: { updated_at: new Date() } }
    );
    const matchedCount = result.matchedCount ?? 0;
    const modifiedCount = result.modifiedCount ?? 0;
    if (matchedCount === 0) {
        return res.status(404).json({ success: false, error: 'no_matching_products', modified_count: 0 });
    }
    if (needCountUpdate > 0) {
        await Tag.updateOne({ _id: tagDoc._id }, { $inc: { product_count: needCountUpdate } }, { timestamps: false });
    }
    await Promise.all([
        ...validIds.map((id: mongoose.Types.ObjectId) => ProductsService.invalidateProductCache(id.toString())),
        cacheService.del('vietcraft:tags:approved'),
        cacheService.del('vietcraft:tags:stats'),
        cacheService.delByPattern('vietcraft:tags:*'),
    ]);
    return res.json({ success: true, modified_count: modifiedCount });
}

// Gắn thẻ từ khóa cơ hội vào các sản phẩm phù hợp của gian hàng (Seasonal & F29)
router.post('/forecast/seasonal/attach-tag', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const rawIds = Array.isArray(req.body?.product_ids) ? req.body.product_ids : [];
        return await attachTagToProducts(req, res, req.body?.tag, rawIds);
    } catch (error: any) {
        return res.status(500).json({ success: false, error: error?.message || 'Lỗi khi gắn thẻ vào sản phẩm.' });
    }
});

router.post('/listings/:id/attach-tag', async (req: AuthenticatedRequest, res: Response) => {
    try {
        return await attachTagToProducts(req, res, req.body?.tag, [req.params.id]);
    } catch (error: any) {
        return res.status(500).json({ success: false, error: error?.message || 'Lỗi khi gắn thẻ vào sản phẩm.' });
    }
});

// ---- Kế hoạch mùa vụ theo kỳ (dịp + năm): lưu vào collection seasonal_plans ----
// Mọi route ghi đều cần `camp_id` + `event_year` để dữ liệu năm này không lẫn sang năm sau.

async function planContext(req: AuthenticatedRequest, res: Response): Promise<{ shopId: mongoose.Types.ObjectId; ref: PlanRef } | null> {
    const viewer = await viewerOrReply(req, res);
    if (!viewer) return null;
    const writableId = writableShopId(viewer);
    if (!writableId) {
        replyDemoReadOnly(res);
        return null;
    }
    const ref = parsePlanRef(req.body);
    if (!ref) {
        res.status(400).json({ success: false, error: 'invalid_param', field: 'camp_id/event_year' });
        return null;
    }
    return { shopId: new mongoose.Types.ObjectId(writableId), ref };
}

const planFilter = (shopId: mongoose.Types.ObjectId, ref: PlanRef) => ({ shop_id: shopId, event_key: ref.event_key, event_year: ref.event_year });

/** Thêm khóa mới vào map chỉ khi map chưa đạt trần; sửa khóa đã có thì luôn được. */
function planMapCapFilter(shopId: mongoose.Types.ObjectId, ref: PlanRef, map: string, key: string, max: number) {
    return {
        ...planFilter(shopId, ref),
        $or: [
            { [`${map}.${key}`]: { $exists: true } },
            { $expr: { $lt: [{ $size: { $objectToArray: { $ifNull: [`$${map}`, {}] } } }, max] } },
        ],
    };
}

const isDuplicateKey = (e: any) => e?.code === 11000;

/**
 * Tạo kế hoạch của kỳ nếu chưa có, rồi cập nhật theo bộ lọc có điều kiện trần (không upsert,
 * vì điều kiện trần dùng $expr). Trả null khi điều kiện không khớp = đã chạm trần.
 */
async function updatePlan(shopId: mongoose.Types.ObjectId, ref: PlanRef, filter: Record<string, unknown>, update: Record<string, unknown>) {
    const base = planFilter(shopId, ref);
    try {
        if (!await SeasonalPlan.exists(base)) {
            // Kế hoạch đầu tiên của dịp: chép ý tưởng kiểu cũ (Shop.settings) của đúng dịp để seller không mất ý tưởng đã lưu
            const shop: any = await Shop.findById(shopId).select('settings.seasonal_preferences').lean();
            const legacy = legacyForCamp(shop?.settings?.seasonal_preferences, ref.event_key);
            const drafts = Object.fromEntries(Object.entries(legacy.idea_drafts).map(([k, v]) => [safeMapKey(k), v]));
            await SeasonalPlan.updateOne(base, {
                $setOnInsert: { saved_ideas: legacy.saved_ideas, idea_drafts: drafts, idea_snapshots: {}, checked_milestones: {}, review: null },
            }, { upsert: true });
        }
    } catch (e) {
        if (!isDuplicateKey(e)) throw e; // hai request cùng tạo: bản còn lại đã tạo xong
    }
    return SeasonalPlan.findOneAndUpdate(filter, update, { new: true }).lean();
}

// Lưu/Bỏ lưu ý tưởng sản phẩm cho kỳ dịp
router.post('/forecast/seasonal/save-idea', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const ctx = await planContext(req, res);
        if (!ctx) return;
        const { idea_id } = req.body || {};
        if (!isSafeKey(idea_id, 200)) {
            return res.status(400).json({ success: false, error: 'invalid_param', field: 'idea_id' });
        }
        const base = planFilter(ctx.shopId, ctx.ref);
        const existing = await SeasonalPlan.exists({ ...base, saved_ideas: idea_id });
        // Giữ nội dung ý tưởng lúc lưu: danh sách ý tưởng đổi hằng ngày theo dữ liệu thị trường
        const snapshot = parseIdeaSnapshot(req.body?.snapshot);
        const updated = existing
            ? await SeasonalPlan.findOneAndUpdate(base, { $pull: { saved_ideas: idea_id } }, { new: true }).lean()
            : await updatePlan(ctx.shopId, ctx.ref,
                { ...base, [`saved_ideas.${MAX_SAVED_IDEAS - 1}`]: { $exists: false } },
                {
                    $addToSet: { saved_ideas: idea_id },
                    ...(snapshot ? { $set: { [`idea_snapshots.${toSafeMapKey(idea_id)}`]: { ...snapshot, saved_at: new Date().toISOString() } } } : {}),
                },
            );
        if (!updated) return res.status(400).json({ success: false, error: 'saved_ideas_limit_reached' });
        return res.json({ success: true, saved_ideas: updated.saved_ideas || [], idea_snapshots: (updated as any).idea_snapshots || {} });
    } catch (error: any) {
        return res.status(500).json({ success: false, error: 'save_failed', message: 'Lỗi khi lưu ý tưởng theo dịp.' });
    }
});

// Áp dụng ý tưởng vào một sản phẩm CÓ SẴN của shop (hoặc bỏ gắn). Thành quả của ý tưởng
// được đo bằng đơn thật của các sản phẩm có source_idea_id trong kỳ dịp.
router.post('/forecast/seasonal/link-product', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const ctx = await planContext(req, res);
        if (!ctx) return;
        const body = parseLinkProductBody(req.body);
        if (body.invalid) return res.status(400).json({ success: false, error: 'invalid_param', field: body.invalid });
        const productOid = new mongoose.Types.ObjectId(body.product_id);
        const owned = await Product.findOne({ _id: productOid, shop_id: ctx.shopId }).select('source_idea_id').lean();
        if (!owned) return res.status(404).json({ success: false, error: 'product_not_found' });
        const previous = (owned as any).source_idea_id || null;
        if (body.linked) {
            await Product.updateOne({ _id: productOid, shop_id: ctx.shopId }, { $set: { source_idea_id: body.idea_id } });
            await updatePlan(ctx.shopId, ctx.ref,
                { ...planFilter(ctx.shopId, ctx.ref), [`saved_ideas.${MAX_SAVED_IDEAS - 1}`]: { $exists: false } },
                { $addToSet: { saved_ideas: body.idea_id } },
            );
        } else if (previous === body.idea_id) {
            await Product.updateOne({ _id: productOid, shop_id: ctx.shopId, source_idea_id: body.idea_id }, { $unset: { source_idea_id: 1 } });
        }
        await ProductsService.invalidateProductCache(body.product_id);
        return res.json({
            success: true,
            product_id: body.product_id,
            source_idea_id: body.linked ? body.idea_id : (previous === body.idea_id ? null : previous),
            previous_idea_id: previous,
        });
    } catch (error: any) {
        return res.status(500).json({ success: false, error: 'save_failed', message: 'Lỗi khi gắn sản phẩm vào ý tưởng.' });
    }
});

// "Gợi ý thêm": nối tối đa 3 ý tưởng AI mới vào danh sách ý tưởng của kỳ dịp (chờ LLM trực tiếp)
const MORE_IDEAS_MESSAGES: Record<string, { status: number; message: string }> = {
    busy: { status: 409, message: 'AI đang soạn ý tưởng cho dịp này, vui lòng đợi.' },
    no_ideas_yet: { status: 409, message: 'Ý tưởng của dịp chưa soạn xong, hãy tải lại trang rồi thử lại.' },
    no_more_signals: { status: 409, message: 'Đã dùng hết dữ liệu dịp này để gợi ý.' },
    limit_reached: { status: 409, message: 'Dịp này đã đủ số ý tưởng tối đa.' },
    no_new_ideas: { status: 409, message: 'AI chưa ra ý tưởng khác các ý tưởng đã có, hãy bấm lại để thử với dữ liệu khác.' },
    llm_unavailable: { status: 503, message: 'AI tạm thời chưa soạn được ý tưởng, vui lòng thử lại sau.' },
};
router.post('/forecast/seasonal/more-ideas',
    userRateLimit(6, 60_000, 'Bạn yêu cầu gợi ý quá nhiều lần, vui lòng đợi một phút rồi thử lại.'),
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const ctx = await planContext(req, res);
            if (!ctx) return;
            const out = await SeasonalAnalyticsService.generateMoreIdeas(ctx.shopId, ctx.ref);
            if ('error' in out) {
                const m = MORE_IDEAS_MESSAGES[out.error];
                return res.status(m.status).json({ success: false, error: out.error, message: m.message });
            }
            return res.json({ success: true, ideas: out.ideas });
        } catch (error: any) {
            return res.status(500).json({ success: false, error: 'more_ideas_failed', message: 'Lỗi khi gợi ý thêm ý tưởng.' });
        }
    });

// Lưu bản chỉnh sửa của seller cho 1 ý tưởng của kỳ dịp (đồng thời lưu snapshot & đưa vào sổ tay trong 1 lượt ghi)
router.post('/forecast/seasonal/idea-draft', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const ctx = await planContext(req, res);
        if (!ctx) return;
        const { idea_id, title, concept, price_vnd, tags } = req.body || {};
        if (!isSafeKey(idea_id, 200)) {
            return res.status(400).json({ success: false, error: 'invalid_param', field: 'idea_id' });
        }
        const parsedPrice = Number(price_vnd);
        const draft = {
            title: typeof title === 'string' ? title.trim().slice(0, 200) : '',
            concept: typeof concept === 'string' ? concept.trim().slice(0, 1000) : '',
            price_vnd: Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : undefined,
            tags: Array.isArray(tags) ? tags.slice(0, 20).map((t: unknown) => String(t).trim().slice(0, 50)).filter(Boolean) : [],
            updated_at: new Date().toISOString(),
        };
        const snapshot = parseIdeaSnapshot(req.body?.snapshot);
        const key = toSafeMapKey(idea_id);
        const setFields: Record<string, unknown> = { [`idea_drafts.${key}`]: draft };
        if (snapshot) {
            setFields[`idea_snapshots.${key}`] = { ...snapshot, saved_at: new Date().toISOString() };
        }
        const updated = await updatePlan(ctx.shopId, ctx.ref,
            planMapCapFilter(ctx.shopId, ctx.ref, 'idea_drafts', key, MAX_DRAFTS_OR_REVIEWS),
            { $set: setFields, $addToSet: { saved_ideas: idea_id } },
        );
        if (!updated) return res.status(400).json({ success: false, error: 'idea_drafts_limit_reached' });
        return res.json({
            success: true,
            idea_drafts: updated.idea_drafts || {},
            saved_ideas: updated.saved_ideas || [],
            idea_snapshots: (updated as any).idea_snapshots || {},
        });
    } catch (error: any) {
        return res.status(500).json({ success: false, error: 'save_failed', message: 'Lỗi khi lưu bản chỉnh sửa ý tưởng.' });
    }
});

// Lưu đánh giá thành quả sau dịp của seller: đánh giá chung (không bắt buộc) + đánh giá riêng từng ý tưởng đã áp dụng
router.post('/forecast/seasonal/review', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const ctx = await planContext(req, res);
        if (!ctx) return;
        const parsed = parseReviewBody(req.body);
        if (parsed.invalid) {
            return res.status(400).json({ success: false, error: 'invalid_param', field: parsed.invalid });
        }
        const updated = await updatePlan(ctx.shopId, ctx.ref, planFilter(ctx.shopId, ctx.ref), {
            $set: { review: parsed.review, idea_reviews: parsed.idea_reviews },
        });
        if (!updated) return res.status(409).json({ success: false, error: 'conflict' });
        return res.json({
            success: true,
            occasion_reviews: { [ctx.ref.event_key]: updated.review },
            idea_reviews: ideaReviewsBySavedIds(updated.idea_reviews, updated.saved_ideas || []),
        });
    } catch (error: any) {
        return res.status(500).json({ success: false, error: 'save_failed', message: 'Lỗi khi lưu đánh giá thành quả.' });
    }
});

// Cập nhật tiến độ checklist mốc thời gian của kỳ dịp
router.post('/forecast/seasonal/milestone', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const ctx = await planContext(req, res);
        if (!ctx) return;
        const { milestone_idx, is_done, idea_id } = req.body || {};
        if (typeof milestone_idx !== 'number' || !Number.isInteger(milestone_idx) || milestone_idx < 0 || milestone_idx > 50) {
            return res.status(400).json({ success: false, error: 'invalid_param', field: 'milestone_idx' });
        }
        if (idea_id !== undefined && idea_id !== null && !isSafeKey(idea_id, 120)) {
            return res.status(400).json({ success: false, error: 'invalid_param', field: 'idea_id' });
        }
        const key = toSafeMapKey(idea_id ? `${idea_id}_${milestone_idx}` : String(milestone_idx));
        const updated = await updatePlan(ctx.shopId, ctx.ref,
            planMapCapFilter(ctx.shopId, ctx.ref, 'checked_milestones', key, MAX_MILESTONES),
            { $set: { [`checked_milestones.${key}`]: Boolean(is_done) } },
        );
        if (!updated) return res.status(400).json({ success: false, error: 'checked_milestones_limit_reached' });
        return res.json({ success: true, checked_milestones: updated.checked_milestones || {} });
    } catch (error: any) {
        return res.status(500).json({ success: false, error: 'save_failed', message: 'Lỗi khi cập nhật tiến độ mốc.' });
    }
});

for (const route of ROUTES) {
    router[route.method](route.path, async (req: AuthenticatedRequest, res: Response) => {
        try {
            const params: Record<string, string> = {};
            for (const [key, value] of Object.entries(req.params)) {
                if (!AiGatewayService.isValidId(value)) {
                    return res.status(400).json({ error: 'invalid_param', field: key });
                }
                params[key] = value;
            }

            const query = pickQuery(req.query, route.query);
            if (!query) return res.status(400).json({ error: 'invalid_param', field: 'query' });

            let body: Record<string, unknown> | undefined;
            if (route.forwardShopIdBody) {
                const target = req.params.shopId ?? req.body?.shop_id;
                if (!AiGatewayService.isValidId(target)) {
                    return res.status(400).json({ error: 'invalid_param', field: 'shop_id' });
                }
                body = { shop_id: target };
            } else if (route.parseBody) {
                const parsed = route.parseBody(req.body);
                if ('invalid' in parsed) return res.status(400).json({ error: 'invalid_param', field: parsed.invalid });
                body = parsed.body;
            } else if (route.method !== 'get' && req.body && typeof req.body === 'object') {
                body = req.body;
            }

            const viewer = await viewerOrReply(req, res);
            if (!viewer) return;

            // Gian hàng thật theo dõi bằng follow của sàn; chỉ shop mẫu mới gọi AI.
            if (route.forwardShopIdBody && !viewer.demo) {
                return await replyLiveTracking(route.method, req.user!.id, String(body!.shop_id), viewer, res);
            }

            const result = await AiGatewayService.call({
                method: route.method.toUpperCase() as 'GET' | 'POST' | 'DELETE',
                path: route.ai(params),
                shopId: viewer.analysed_shop_id!,
                query,
                body,
                timeoutMs: route.timeoutMs,
            });

            if (result.status === 401) {
                return res.status(502).json({ error: 'ai_gateway_rejected' });
            }

            // Phản hồi thành công giữ nguyên vỏ {data, meta, error} của hợp đồng AI và gắn thêm
            // `viewer`, để mọi màn hình biết đang xem shop thật hay shop mẫu.
            if (result.status < 400 && result.body && result.body.data && route.path === '/forecast/seasonal') {
                await SeasonalAnalyticsService.enrichSeasonalData(result.body.data, req, viewer);
            }

            const payload = result.status < 400 && result.body && typeof result.body === 'object'
                ? { ...result.body, viewer }
                : result.body;
            return res.status(result.status).json(payload);
        } catch (error: any) {
            return res.status(500).json({ error: error?.message || 'Lỗi khi đọc số liệu phân tích.' });
        }
    });
}

export const sellerAnalyticsRouter = router;
export default sellerAnalyticsRouter;
