import mongoose from 'mongoose';
import { Product as MongoProduct } from '../infrastructure/models/product.model';
import { ProductVariant as MongoVariant } from '../infrastructure/models/product-variant.model';
import { Shop } from '../infrastructure/models/shop.model';
import { User } from '../../user/infrastructure/models/user.model';
import { Category } from '../../category';
import { categoryService } from '../../category/application/category.service';
import { Tag } from '../../tags';
import { tagsService } from '../../tags/application/tags.service';
import { Design } from '../../design/infrastructure/models/design.model';
import { generateSlug } from '../../../shared/utils/slug';
import { BlankClient, Blank } from './blank-client.service';
import { generateMockup } from './mockup.service';
import { resolveColorHex } from './mockup-color';
import { RenderColor, RenderedColor, RenderPlacement, renderColorMockups } from './mockup-render.service';
import { normalizeRole } from '../../../app/middleware/auth.middleware';
import {
    ProductItemResponseDTO,
    ProductFormDataDTO,
    ProductStatus,
    ProductColorVariantDTO,
    ProductSkuInputDTO,
    InventoryTrendPointDTO,
    ProductFilterQueryDTO,
    PaginatedProductsResponseDTO,
    SearchProductsParams,
    SuggestResultDTO
} from './product.dto';
import { SearchLog } from '../../analytics/infrastructure/models/search-log.model';
import { BannedKeyword } from '../../analytics/infrastructure/models/banned-keyword.model';
import { ProductEvent } from '../../analytics/infrastructure/models/product-event.model';
import { shouldLogSearch, rankSuggestions, SUGGEST_PROJECTION } from './product-search.helpers';
import { buildKeywordSuggestions, fetchLoggedKeywords, fetchPopularKeywords, fetchPopularSearches } from './suggest-keywords';
import { getTrendingKeywords as fetchTrendingKeywords } from './trending-keywords';
import { buildTermsMatch, buildSearchPipeline } from './product-search.pipeline';
import { findSearchHits } from './atlas-search';
import { getSoldCounts } from './product-sold';
import { RecommendService } from './recommend/recommend.service';
import { normalizeVi, nfcLower, escapeRegex, accentInsensitive, extractSearchTerms } from '../../../shared/utils/vietnamese-search.util';
import { logger } from '../../../shared/utils/logger';
import { cacheService } from '../../../shared/services/cache.service';
import { ShopService } from './shop.service';
import { R06_DELIVERED_WINDOW_HOURS } from '../../order/application/return-policy';
import { CommissionSetting } from '../../../shared/services/commission-setting.service';
import { withCommission } from '../../../shared/utils/commission';
import { uploadImage, isCloudinaryEnabled } from '../../../infrastructure/storage/cloudinary.service';
import { contentModerationService } from '../../../shared/services/content-moderation.service';
import { normalizeMaterials } from '../../../shared/utils/materials';
import { AiGatewayService } from '../../analytics/application/ai-gateway.service';

function getColorHex(colorName: string): string {
    const mapped = resolveColorHex(colorName);
    if (mapped) return mapped;

    const lower = (colorName || '').toLowerCase();
    if (lower.includes('nâu') || lower.includes('brown')) return '#5C4033';
    if (lower.includes('gỗ') || lower.includes('sồi') || lower.includes('oak')) return '#C29B38';
    if (lower.includes('đen') || lower.includes('black')) return '#1C1C1C';
    if (lower.includes('xanh lục') || lower.includes('xanh lá') || lower.includes('rêu') || lower.includes('chuối') || lower.includes('green')) return '#15803D';
    if (lower.includes('navy') || lower.includes('chàm') || lower.includes('lam') || lower.includes('xanh dương') || lower.includes('blue')) return '#1D4ED8';
    if (lower.includes('xanh')) return '#3B82F6';
    if (lower.includes('trắng') || lower.includes('white') || lower.includes('ngà')) return '#F9FAFB';
    if (lower.includes('kem') || lower.includes('be') || lower.includes('beige')) return '#EFE5D1';
    if (lower.includes('đỏ') || lower.includes('đô') || lower.includes('red')) return '#DC2626';
    if (lower.includes('cam') || lower.includes('orange')) return '#EA580C';
    if (lower.includes('vàng') || lower.includes('yellow')) return '#EAB308';
    if (lower.includes('hồng') || lower.includes('pink')) return '#EC4899';
    if (lower.includes('tím') || lower.includes('purple') || lower.includes('violet')) return '#9333EA';
    if (lower.includes('xám') || lower.includes('ghi') || lower.includes('bạc') || lower.includes('gray') || lower.includes('grey')) return '#9CA3AF';
    return '#9CA3AF';
}

/** Điểm sản phẩm tính thẳng từ reviews (bỏ review bị báo cáo), cùng công thức với Review.recalculateRatings. */
async function liveProductRating(productId: mongoose.Types.ObjectId): Promise<{ averageRating: number; ratingCount: number }> {
    const [row] = await mongoose.connection.collection('reviews').aggregate([
        { $match: { product_id: productId, is_reported: { $ne: true } } },
        { $group: { _id: null, avg: { $avg: '$rating' }, n: { $sum: 1 } } },
    ]).toArray();
    return row ? { averageRating: Number(row.avg.toFixed(1)), ratingCount: row.n } : { averageRating: 0, ratingCount: 0 };
}

function mapToProductItemResponse(
    product: any, 
    variants: any[], 
    shop?: any, 
    soldCount = 0,
    customTrend?: number[]
): ProductItemResponseDTO {
    const mainVariant = variants[0];
    const price = mainVariant ? parseFloat(mainVariant.retail_price?.toString() || '0') : 0;
    const totalStock = variants.reduce((sum, v) => sum + (Number(v.stock_quantity) || 0), 0);
    const stockValue = price * totalStock;
    const sku = mainVariant?.sku || `VC-PRD-${product._id.toString().substring(18).toUpperCase()}`;

    const seenColors = new Set<string>();
    const colors: ProductColorVariantDTO[] = [];
    for (const v of variants) {
        if (v.color && !seenColors.has(v.color.trim().toLowerCase())) {
            seenColors.add(v.color.trim().toLowerCase());
            const hex = (v.mockup_image && v.mockup_image.startsWith('#')) ? v.mockup_image : getColorHex(v.color);
            colors.push({
                name: v.color,
                hex: hex
            });
        }
    }
    const distinctSizes = [...new Set(variants.map(v => v.size).filter(Boolean))] as string[];

    const status: ProductStatus = product.listing_status === 'INACTIVE'
        ? 'INACTIVE'
        : (totalStock > 0 ? 'ACTIVE' : 'OUT_OF_STOCK');

    const images = Array.isArray(product.images) && product.images.length > 0
        ? product.images
        : ['https://images.unsplash.com/photo-1592078615290-033ee584e267?auto=format&fit=crop&w=600&q=80'];

    const thumbnail = images[0];

    const legacyOriginal = product.rejection_reason && !isNaN(Number(product.rejection_reason))
        ? Number(product.rejection_reason)
        : undefined;
    const originalPrice = product.original_price
        ?? legacyOriginal
        ?? undefined;
    const baseRank = product.display_rank ?? product.stock_alert_threshold ?? 1;

    // Tương tác 7 ngày gần nhất lấy từ sự kiện thật (mapMany truyền vào). Không có sự kiện nghĩa là
    // không ai tương tác: trả về 7 điểm 0 thay vì tự sinh đường cong (quy tắc chống fix cứng số liệu).
    const engagementTrend = customTrend && customTrend.length >= 2 ? customTrend : Array(7).fill(0);

    // Chưa lưu lịch sử tồn kho theo thời gian, nên không trả điểm nào — giao diện hiện "chưa có dữ liệu".
    const inventoryTrends: InventoryTrendPointDTO[] = [];

    const location = product.location || (product.tags && product.tags[0]) || '';

    const mappedVariants = variants.map(v => ({
        id: v._id.toString(),
        name: [v.color, v.size, v.material].filter(Boolean).join(' - ') || 'Standard',
        color: v.color,
        size: v.size,
        material: v.material,
        price: parseFloat(v.retail_price?.toString() || '0'),
        stock: Number(v.stock_quantity) || 0,
        mockupImage: v.mockup_image,
    }));

    return {
        id: product._id.toString(),
        sku,
        title: product.title,
        category: product.categories?.[0] || '',
        price,
        originalPrice,
        stock: totalStock,
        stockValue,
        status,
        location,
        rank: baseRank,
        description: product.description || '',
        thumbnail,
        images,
        colors: colors.length > 0 ? colors : [{ name: 'Tự nhiên', hex: '#5C4033' }],
        sizes: distinctSizes.length > 0 ? distinctSizes : undefined,
        engagementTrend,
        inventoryTrends,
        variants: mappedVariants,
        variantMode: product.variant_mode === 'SKU' ? 'SKU' : undefined,
        shopInfo: shop ? {
            id: shop._id.toString(),
            name: shop.shop_name,
            logo: shop.logo,
            rating: (shop.rating_count ?? 0) > 0 ? (shop.average_rating ?? 0) : 0,
            ratingCount: shop.rating_count ?? 0,
        } : undefined,
        sellerId: product.shop_id ? product.shop_id.toString() : undefined,
        tags: product.tags || [],
        materials: product.materials || [],
        rating: (typeof product.rating_count === 'number' && product.rating_count > 0)
            ? (typeof product.average_rating === 'number' ? product.average_rating : 0)
            : 0,
        ratingCount: typeof product.rating_count === 'number' ? product.rating_count : 0,
        allowCustomization: Boolean(product.allow_customization),
        customizationType: product.customization_type || 'NONE',
        productType: product.product_type || 'READY_TO_SHIP',
        soldCount,
        createdAt: product.created_at ? new Date(product.created_at).toISOString() : new Date().toISOString(),
        updatedAt: product.updated_at ? new Date(product.updated_at).toISOString() : new Date().toISOString(),
    };
}



/**
 * URL ảnh sản phẩm được lưu: đường dẫn nội bộ (/uploads, /images), data:image (đã thử đẩy Cloudinary),
 * hoặc https tới host công khai. Chặn http:, javascript:, file:, localhost và IP nội bộ/riêng
 * (trình duyệt người mua sẽ tải ảnh -> dò mạng nội bộ, theo dõi người xem qua http).
 */
export function isAcceptableImageUrl(raw: string): boolean {
    const value = raw.trim();
    if (value.length > 2048) return false;
    if (/^\/(uploads|images)\/[\w\-./%]+$/.test(value) && !value.includes('..')) return true;
    if (/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(value)) return true;
    let u: URL;
    try {
        u = new URL(value);
    } catch {
        return false;
    }
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith('[')) return false; // IP literal
    return true;
}

export class ValidationError extends Error {
    errors: string[];
    constructor(errors: string[]) {
        super(errors.join('; '));
        this.name = 'ValidationError';
        this.errors = errors;
    }
}

export class ForbiddenError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ForbiddenError';
    }
}

interface VariantInput {
    color?: string;
    size?: string;
    material?: string;
    sku?: string;
    price?: number;
    base_cost?: number;
    stock?: number;
    mockup_image?: string;
}

interface ValidatedProductData {
    title: string;
    description: string;
    images: string[];
    category: { _id: mongoose.Types.ObjectId; name: string };
    tagDocs: { _id: mongoose.Types.ObjectId; name: string }[];
    newTagNames: string[];
    variants: VariantInput[];
    usesPrintify: boolean;
    isPod: boolean;
    blank?: Blank;
    podVariants?: { sku: string; markup: number; stock: number }[];
    designPlacements?: { design_id: string; print_area_key: string; x: number; y: number; scale: number; rotation: number }[];
}

export interface ProductActor {
    id: string;
    role: string;
}

// Sản phẩm khách được thấy: đã đăng, không bị ẩn, đã qua kiểm duyệt (cùng luật với trang tìm kiếm).
// listing_status không lọc ở đây để link cũ của sản phẩm ngừng bán vẫn mở được và hiện "ngừng bán".
export const PUBLIC_QUERY = { status: 'PUBLISHED', is_hidden: { $ne: true }, moderation_status: 'APPROVED' } as const;

export class ProductsService {

    static async validate(payload: any, opts: { partial?: boolean; sellerId?: string } = {}): Promise<ValidatedProductData> {
        const errors: string[] = [];
        const partial = opts.partial === true;

        const title = typeof payload.title === 'string' ? payload.title.trim() : '';
        if (!partial || payload.title !== undefined) {
            if (!title) errors.push('title is required');
        }

        const description = typeof payload.description === 'string' ? payload.description.trim() : '';
        if (!partial || payload.description !== undefined) {
            if (!description || description.length < 10) errors.push('description must be at least 10 characters');
        }

        let category: any = null;
        if (!partial || payload.categoryId !== undefined) {
            const categoryId = payload.categoryId;
            if (!categoryId || !mongoose.Types.ObjectId.isValid(categoryId)) {
                errors.push('categoryId is required and must be valid');
            } else {
                category = await Category.findById(categoryId).lean();
                if (!category) errors.push('category does not exist');
                else if (category.is_active === false) errors.push('category is not active');
            }
        }

        let tagDocs: any[] = [];
        if (payload.tagIds !== undefined) {
            const tagIds = Array.isArray(payload.tagIds) ? payload.tagIds : [];
            const invalid = tagIds.filter((t: any) => !mongoose.Types.ObjectId.isValid(t));
            if (invalid.length) errors.push(`invalid tag id(s): ${invalid.join(', ')}`);
            const validIds = tagIds.filter((t: any) => mongoose.Types.ObjectId.isValid(t));
            tagDocs = await Tag.find({ _id: { $in: validIds } }).lean();
            if (tagDocs.length !== validIds.length) errors.push('one or more tags do not exist');
        }
        const newTagNames: string[] = Array.isArray(payload.newTagNames)
            ? payload.newTagNames.map((n: any) => String(n || '').trim()).filter(Boolean)
            : [];

        const isPod = payload.blankId !== undefined && payload.blankId !== null && payload.blankId !== '';

        const images: string[] = Array.isArray(payload.images) ? payload.images.filter((i: any) => typeof i === 'string' && i.trim()) : [];
        if (!isPod && (!partial || payload.images !== undefined)) {
            if (images.length === 0) errors.push('at least one image/mockup is required');
        }

        const usesPrintify = payload.product_type === 'POD_TEMPLATE' || !!payload.printify;
        let variants: VariantInput[] = Array.isArray(payload.variants) ? payload.variants : [];
        if (!isPod && (!partial || payload.variants !== undefined || payload.price !== undefined)) {
            if (variants.length === 0) {
                if (typeof payload.price === 'number') {
                    variants = [{ price: payload.price, stock: payload.stock ?? 100, material: payload.material }];
                } else {
                    errors.push('at least one variant is required');
                }
            }
            variants.forEach((v, i) => {
                if (typeof v.price !== 'number' || v.price <= 0) errors.push(`variant[${i}].price must be > 0`);
                if (v.stock !== undefined && (typeof v.stock !== 'number' || v.stock < 0)) errors.push(`variant[${i}].stock must be >= 0`);


                if (usesPrintify && !v.sku) errors.push(`variant[${i}] from Printify must have a sku`);
            });
        }

        let blank: Blank | undefined;
        let podVariants: { sku: string; color?: string; size?: string; material?: string; base_cost?: number; markup: number; stock: number }[] | undefined;
        let designPlacements: any[] | undefined;
        if (isPod) {
            const currentSellerId = payload._sellerId || opts.sellerId;
            try {
                blank = await BlankClient.getBlank(payload.blankId, currentSellerId);
            } catch (e: any) {
                errors.push(`không lấy được phôi: ${e.message}`);
            }
            if (blank && blank.is_active === false) errors.push('phôi không còn cung ứng');
            if (payload.blankId && !blank) errors.push('phôi không tồn tại');

            const rawVars = Array.isArray(payload.variants) ? payload.variants : [];
            if (rawVars.length === 0) errors.push('cần ít nhất 1 biến thể (chọn từ phôi)');
            podVariants = [];
            const seenSku = new Set<string>();
            rawVars.forEach((v: any, i: number) => {
                const vari = blank?.variations.find(bv => bv.sku === v.sku);
                const sku = String(v.sku || `custom-${i}`).trim();
                if (seenSku.has(sku)) { errors.push(`variant[${i}].sku bị trùng`); return; }
                seenSku.add(sku);
                const markup = Number(v.markup ?? 0);
                if (!Number.isFinite(markup) || markup < 0) errors.push(`variant[${i}].markup phải là số >= 0`);
                const stock = Number(v.stock ?? 100);
                if (!Number.isFinite(stock) || stock < 0) errors.push(`variant[${i}].stock phải là số >= 0`);
                podVariants!.push({
                    sku,
                    color: v.color || vari?.color || 'Màu mặc định',
                    size: v.size || vari?.size || 'Freesize',
                    material: v.material || vari?.material || (blank as any)?.material || 'Cotton',
                    base_cost: Number(v.base_cost ?? vari?.base_cost ?? 50000),
                    markup,
                    stock
                });
            });

            const rawPl = Array.isArray(payload.designPlacements) ? payload.designPlacements : [];
            if (rawPl.length === 0) errors.push('cần ít nhất 1 thiết kế đặt lên phôi (designPlacements)');
            designPlacements = [];
            const ownDesign = async (id: string): Promise<boolean> => {
                if (!id || !mongoose.Types.ObjectId.isValid(id)) return false;
                const d = await Design.findById(id).lean();
                if (!d) return false;
                if (payload._sellerId && d.seller_id.toString() !== String(payload._sellerId)) return false;
                return true;
            };
            let totalContentLayers = 0;
            for (let i = 0; i < rawPl.length; i++) {
                const p = rawPl[i];
                const key = p.print_area_key || (blank?.print_areas?.[0]?.key ?? 'front');
                const rawLayers = Array.isArray(p.layers) ? p.layers : null;

                if (rawLayers) {
                    const layers: any[] = [];
                    for (let j = 0; j < rawLayers.length; j++) {
                        const l = rawLayers[j];
                        const scale = Number(l.scale ?? 1);
                        if (!Number.isFinite(scale) || scale <= 0) { errors.push(`layer[${i}.${j}].scale phải > 0`); continue; }
                        const base = {
                            x: Number(l.x ?? 0) || 0, y: Number(l.y ?? 0) || 0, scale,
                            rotation: Number.isFinite(Number(l.rotation)) ? Number(l.rotation) : 0,
                        };
                        if (l.type === 'image') {
                            if (!(await ownDesign(l.design_id))) { errors.push(`layer[${i}.${j}] ảnh không tồn tại hoặc không thuộc về bạn`); continue; }
                            layers.push({ type: 'image', design_id: l.design_id, width: Number(l.width) || undefined, ...base });
                            totalContentLayers++;
                        } else if (l.type === 'text') {
                            const text = String(l.text ?? '').trim();
                            if (!text) { errors.push(`layer[${i}.${j}] text rỗng`); continue; }
                            layers.push({
                                type: 'text', text: text.slice(0, 120),
                                font_family: l.font_family, font_size: Number(l.font_size) || 40,
                                font_weight: l.font_weight, color: l.color || '#1a1a1a', align: l.align,
                                width: Number(l.width) || undefined, ...base,
                            });
                            totalContentLayers++;
                        } else if (l.type === 'shape') {
                            layers.push({
                                type: 'shape', shape: l.shape || 'rect',
                                fill: l.fill || '#7c3aed', stroke: l.stroke || 'none', stroke_width: Number(l.stroke_width) || 0,
                                width: Number(l.width) || 120, height: Number(l.height) || 120, ...base,
                            });
                            totalContentLayers++;
                        } else {
                            errors.push(`layer[${i}.${j}].type không hợp lệ`);
                        }
                    }
                    if (layers.length) designPlacements.push({ print_area_key: key, x: 0, y: 0, scale: 1, rotation: 0, layers });
                } else {
                    if (!(await ownDesign(p.design_id))) { errors.push(`designPlacements[${i}] thiết kế không tồn tại hoặc không thuộc về bạn`); continue; }
                    const scale = Number(p.scale ?? 1);
                    if (!Number.isFinite(scale) || scale <= 0) { errors.push(`designPlacements[${i}].scale phải > 0`); continue; }
                    const rotation = Number(p.rotation ?? 0);
                    designPlacements.push({
                        design_id: p.design_id, print_area_key: key,
                        x: Number(p.x ?? 0) || 0, y: Number(p.y ?? 0) || 0,
                        scale, rotation: Number.isFinite(rotation) ? rotation : 0,
                    });
                    totalContentLayers++;
                }
            }
            if (rawPl.length > 0 && totalContentLayers === 0 && !errors.length) errors.push('cần ít nhất 1 nội dung thiết kế trên phôi');
        }

        if (errors.length) throw new ValidationError(errors);

        return {
            title,
            description,
            images,
            category: category ? { _id: category._id, name: category.name } : (null as any),
            tagDocs: tagDocs.map(t => ({ _id: t._id, name: t.name })),
            newTagNames,
            variants,
            usesPrintify,
            isPod,
            blank,
            podVariants,
            designPlacements,
        };
    }

    static async uniqueSlug(title: string, excludeId?: string): Promise<string> {
        const base = generateSlug(title);
        let slug = base;
        let n = 1;
        while (true) {
            const clash: any = await MongoProduct.findOne({ slug }).select('_id').lean();
            if (!clash || (excludeId && clash._id.toString() === excludeId)) return slug;
            n += 1;
            slug = `${base}-${n}`;
        }
    }

    /** Kiểm bảng phân loại seller gửi lên: tên mẫu bắt buộc, giá > 0, kho nguyên >= 0, không trùng (mẫu, size). */
    static normalizeSkus(raw: unknown): ProductSkuInputDTO[] {
        if (!Array.isArray(raw) || raw.length === 0) throw new ValidationError(['Bảng phân loại phải có ít nhất 1 dòng']);
        if (raw.length > 200) throw new ValidationError(['Tối đa 200 phân loại cho 1 sản phẩm']);
        const errors: string[] = [];
        const seen = new Set<string>();
        const out = raw.map((r: any, i) => {
            const option = String(r?.option ?? '').trim().slice(0, 80);
            const size = String(r?.size ?? '').trim().slice(0, 30) || undefined;
            const image = typeof r?.image === 'string' && /^(https?:\/\/|\/)/.test(r.image) ? r.image : undefined;
            const price = Number(r?.price);
            const stock = Number(r?.stock);
            const label = [option, size].filter(Boolean).join(' / ') || `dòng ${i + 1}`;
            if (!option) errors.push(`Phân loại dòng ${i + 1} chưa có tên mẫu`);
            if (!Number.isFinite(price) || price <= 0) errors.push(`Giá của "${label}" phải lớn hơn 0`);
            if (!Number.isInteger(stock) || stock < 0) errors.push(`Kho của "${label}" phải là số nguyên >= 0`);
            const key = `${option.toLowerCase()}|${(size || '').toLowerCase()}`;
            if (seen.has(key)) errors.push(`Phân loại "${label}" bị trùng`);
            seen.add(key);
            return { option, size, image, price, stock };
        });
        if (errors.length) throw new ValidationError(errors);
        return out;
    }

    /**
     * Ghi bảng phân loại thành các dòng product_variants (color = tên mẫu, mockup_image = ảnh mẫu).
     * Dòng trùng (mẫu, size) với dòng cũ được cập nhật tại chỗ để giữ _id — giỏ hàng/đơn cũ vẫn trỏ đúng SKU.
     */
    private static async writeSkus(productId: mongoose.Types.ObjectId, skus: ProductSkuInputDTO[], baseSku: string, commissionPercent: number) {
        const key = (color?: string, size?: string) => `${(color || '').trim().toLowerCase()}|${(size || '').trim().toLowerCase()}`;
        const existing = await MongoVariant.find({ product_id: productId }).lean();
        const byKey = new Map(existing.map(v => [key(v.color, v.size), v]));
        const kept = new Set<string>();
        const optionIndex = new Map<string, number>();
        for (const s of skus) {
            if (!optionIndex.has(s.option)) optionIndex.set(s.option, optionIndex.size + 1);
            const fields = {
                color: s.option,
                size: s.size,
                retail_price: mongoose.Types.Decimal128.fromString(withCommission(s.price, commissionPercent).toString()),
                stock_quantity: s.stock,
                is_active: true,
            };
            const old = byKey.get(key(s.option, s.size));
            if (old) {
                kept.add(old._id.toString());
                await MongoVariant.updateOne(
                    { _id: old._id },
                    s.image ? { $set: { ...fields, mockup_image: s.image } } : { $set: fields, $unset: { mockup_image: 1 } },
                );
            } else {
                const sku = `${baseSku}-${optionIndex.get(s.option)}${s.size ? '-' + s.size : ''}`;
                // 0 = chưa có giá vốn: không đoán từ giá bán; dòng cũ giữ nguyên giá vốn đang có.
                await MongoVariant.create({ product_id: productId, sku, mockup_image: s.image, base_cost: mongoose.Types.Decimal128.fromString('0'), ...fields });
            }
        }
        const removed = existing.filter(v => !kept.has(v._id.toString())).map(v => v._id);
        if (removed.length) await MongoVariant.deleteMany({ _id: { $in: removed } });
        await MongoProduct.updateOne({ _id: productId }, { $set: { variant_mode: 'SKU' } });
    }

    private static async writeVariants(productId: mongoose.Types.ObjectId, variants: VariantInput[]) {
        await MongoVariant.deleteMany({ product_id: productId });
        const docs = variants.map((v, i) => ({
            product_id: productId,
            sku: v.sku || `SKU-${productId.toString().slice(-6)}-${i + 1}`,
            color: v.color,
            size: v.size,
            material: v.material,
            mockup_image: v.mockup_image,
            base_cost: mongoose.Types.Decimal128.fromString((Number(v.base_cost) || 0).toString()),
            retail_price: mongoose.Types.Decimal128.fromString((v.price || 0).toString()),
            stock_quantity: v.stock ?? 100,
            is_active: true,
        }));
        await MongoVariant.insertMany(docs);
    }

    static async resolveProposedTags(names: string[], sellerId: string): Promise<{ docs: { _id: mongoose.Types.ObjectId; name: string }[]; proposed: number }> {
        const docs: { _id: mongoose.Types.ObjectId; name: string }[] = [];
        let proposed = 0;
        for (const name of names) {
            const trimmed = String(name || '').trim();
            if (!trimmed) continue;

            // Kiểm tra từ cấm cho thẻ đề xuất
            const check = await contentModerationService.checkContent(trimmed);
            if (!check.isClean) {
                throw new Error(`Thẻ "${trimmed}" không thể sử dụng: ${check.reason || 'chứa từ ngữ không phù hợp'}`);
            }

            const slug = generateSlug(trimmed);
            if (!slug) continue;
            let tag: any = await Tag.findOne({ slug }).lean();
            if (tag && (tag.status === 'banned' || tag.review_status === 'banned')) {
                throw new Error(`Thẻ "${trimmed}" đã bị cấm bởi Ban quản trị sàn`);
            }
            if (!tag) {
                tag = await Tag.create({
                    name: trimmed,
                    slug,
                    status: 'active', // Cho phép dùng ngay
                    review_status: 'pending', // Chờ Admin rà soát sau
                    proposed_by: sellerId
                });
                proposed += 1;
            }
            docs.push({ _id: tag._id, name: tag.name });
        }
        return { docs, proposed };
    }


    private static async resolveShop(sellerId: string) {
        const ownerId = new mongoose.Types.ObjectId(sellerId);
        let shop = await Shop.findOne({ owner_id: ownerId });
        if (!shop) {
            const owner: any = await User.findById(ownerId).select('full_name email').lean();
            const displayName = owner?.full_name || owner?.email?.split('@')[0] || 'Gian hàng mới';
            shop = await Shop.create({
                owner_id: ownerId,
                shop_name: `Xưởng ${displayName}`,
                slug: await ProductsService.uniqueShopSlug(displayName, sellerId),
                average_rating: 5.0,
                listing_count: 0,
            });
        }
        return shop;
    }

    private static async uniqueShopSlug(name: string, sellerId: string): Promise<string> {
        const base = generateSlug(name) || `shop-${sellerId.slice(-6)}`;
        let slug = base;
        let n = 1;
        while (await Shop.exists({ slug })) {
            n += 1;
            slug = `${base}-${n}`;
        }
        return slug;
    }

    private static async assertOwnership(mp: any, actor: ProductActor) {
        if (normalizeRole(actor.role) === 'admin') return;
        const shop = await Shop.findById(mp.shop_id).lean();
        if (!shop || shop.owner_id.toString() !== actor.id) {
            throw new ForbiddenError('Bạn chỉ có thể thao tác trên sản phẩm của gian hàng mình');
        }
    }

    private static buildQuery(base: any, filter?: ProductFilterQueryDTO): any {
        const query: any = { ...base };

        if (filter?.status && filter.status !== 'ALL') {
            query.listing_status = filter.status === 'OUT_OF_STOCK' ? 'ACTIVE' : filter.status;
        }

        if (filter?.category && filter.category.trim() !== ''
            && filter.category !== 'Tất cả danh mục' && filter.category !== 'ALL') {
            query.categories = { $regex: escapeRegex(filter.category.trim()), $options: 'i' };
        }

        if (filter?.search && filter.search.trim() !== '') {
            const safeRegex = escapeRegex(filter.search.trim());
            query.$or = [
                { title: { $regex: safeRegex, $options: 'i' } },
                { description: { $regex: safeRegex, $options: 'i' } },
                { tags: { $regex: safeRegex, $options: 'i' } }
            ];
        }

        return query;
    }

    private static async page(query: any, filter?: ProductFilterQueryDTO): Promise<PaginatedProductsResponseDTO> {
        const page = Math.max(1, Number(filter?.page) || 1);
        const limit = Math.max(1, Number(filter?.limit || filter?.pageSize) || 6);
        const skip = (page - 1) * limit;

        const sort = filter?.sort;
        let docsPromise: Promise<any[]>;
        if (sort === 'price_asc' || sort === 'price_desc' || sort === 'stock_asc' || sort === 'stock_desc') {
            const dir = sort.endsWith('_asc') ? 1 : -1;
            const field = sort.startsWith('price') ? '_minPrice' : '_totalStock';
            docsPromise = MongoProduct.aggregate([
                { $match: query },
                {
                    $lookup: {
                        from: 'product_variants',
                        localField: '_id',
                        foreignField: 'product_id',
                        as: '_variants'
                    }
                },
                {
                    $addFields: {
                        _minPrice: { $min: '$_variants.retail_price' },
                        _totalStock: { $sum: '$_variants.stock_quantity' }
                    }
                },
                { $sort: { [field]: dir, created_at: -1 } },
                { $skip: skip },
                { $limit: limit }
            ]).exec();
        } else if (filter?.search && (!sort || sort === 'relevance')) {
            // SEO Nội sàn: Ưu tiên hiển thị sản phẩm của Shop có điểm uy tín cao (SRS)
            docsPromise = MongoProduct.aggregate([
                { $match: query },
                {
                    $lookup: {
                        from: 'shops',
                        localField: 'shop_id',
                        foreignField: '_id',
                        as: '_shop'
                    }
                },
                {
                    $addFields: {
                        _reputationScore: { $ifNull: [{ $arrayElemAt: ['$_shop.reputation_score', 0] }, 80] }
                    }
                },
                { $sort: { _reputationScore: -1, created_at: -1 } },
                { $skip: skip },
                { $limit: limit }
            ]).exec();
        } else {
            const sortOption: any = sort === 'rank_asc'
                ? { display_rank: 1, created_at: -1 }
                : { created_at: -1 };
            docsPromise = MongoProduct.find(query).sort(sortOption).skip(skip).limit(limit).lean().exec();
        }

        const [total, docs] = await Promise.all([
            MongoProduct.countDocuments(query),
            docsPromise
        ]);
        const totalPages = Math.max(1, Math.ceil(total / limit));

        const items = await ProductsService.mapMany(docs);
        return { items, total, page, limit, totalPages };
    }
    static async mapMany(docs: any[], soldMap?: Map<string, number>): Promise<ProductItemResponseDTO[]> {
        if (docs.length === 0) return [];

        const productIds = docs.map(p => p._id);
        const shopIds = [...new Set(docs.map(p => p.shop_id).filter(Boolean).map((s: any) => s.toString()))];
        const sevenDaysAgo = new Date(Date.now() - 7 * 86_400_000);

        const [allVariants, allShops, sold, eventRows] = await Promise.all([
            MongoVariant.find({ product_id: { $in: productIds } }).lean(),
            Shop.find({ _id: { $in: shopIds.map(id => new mongoose.Types.ObjectId(id)) } }).lean(),
            soldMap ?? getSoldCounts(productIds),
            ProductEvent.aggregate([
                {
                    $match: {
                        product_id: { $in: productIds },
                        created_at: { $gte: sevenDaysAgo }
                    }
                },
                {
                    $group: {
                        _id: {
                            product_id: '$product_id',
                            day: { $dateToString: { format: '%Y-%m-%d', date: '$created_at' } }
                        },
                        count: { $sum: 1 }
                    }
                }
            ]).catch(() => [])
        ]);

        const dayKeys: string[] = [];
        const now = new Date();
        for (let i = 6; i >= 0; i--) {
            const d = new Date(now.getTime() - i * 86_400_000);
            dayKeys.push(d.toISOString().slice(0, 10));
        }

        const eventsByProductDay = new Map<string, Map<string, number>>();
        for (const row of (eventRows || [])) {
            const pid = row._id?.product_id?.toString();
            const day = row._id?.day;
            if (pid && day) {
                if (!eventsByProductDay.has(pid)) eventsByProductDay.set(pid, new Map());
                eventsByProductDay.get(pid)!.set(day, row.count);
            }
        }

        const realTrendsByProduct = new Map<string, number[]>();
        for (const [pid, dayMap] of eventsByProductDay.entries()) {
            const points = dayKeys.map(k => dayMap.get(k) || 0);
            if (points.some(p => p > 0)) {
                realTrendsByProduct.set(pid, points);
            }
        }

        const variantsByProductId = new Map<string, any[]>();
        for (const v of allVariants) {
            const pid = v.product_id.toString();
            if (!variantsByProductId.has(pid)) variantsByProductId.set(pid, []);
            variantsByProductId.get(pid)!.push(v);
        }

        const shopsById = new Map<string, any>();
        for (const s of allShops) shopsById.set(s._id.toString(), s);

        return docs.map(mp => {
            const pid = mp._id.toString();
            return mapToProductItemResponse(
                mp,
                variantsByProductId.get(pid) || [],
                shopsById.get(mp.shop_id?.toString()),
                sold.get(pid) ?? 0,
                realTrendsByProduct.get(pid)
            );
        });
    }

    public static async invalidateProductCache(productId?: string): Promise<void> {
        try {
            await Promise.all([
                cacheService.delByPattern('vietcraft:products:list:*'),
                cacheService.delByPattern('vietcraft:products:related:*'),
                cacheService.del('vietcraft:shops:featured'),
                productId ? cacheService.del(`vietcraft:products:detail:${productId}`) : Promise.resolve(),
            ]);
        } catch (err: any) {
            logger.warn(`Failed to invalidate product cache: ${err.message}`);
        }
    }

    static async getAll(filter?: ProductFilterQueryDTO): Promise<PaginatedProductsResponseDTO> {
        const cacheKey = `vietcraft:products:list:${cacheService.hashKey(filter)}`;
        return cacheService.getOrSet(cacheKey, async () => {
            const base: any = { ...PUBLIC_QUERY };

            if (filter?.sellerId && mongoose.Types.ObjectId.isValid(filter.sellerId)) {
                const sellerShop = await Shop.findOne({ owner_id: new mongoose.Types.ObjectId(filter.sellerId) }).lean();
                if (!sellerShop) return { items: [], total: 0, page: 1, limit: Number(filter?.limit || filter?.pageSize) || 6, totalPages: 0 };
                base.shop_id = sellerShop._id;
            } else if (filter?.shopId) {
                if (mongoose.Types.ObjectId.isValid(filter.shopId)) {
                    base.shop_id = new mongoose.Types.ObjectId(filter.shopId);
                } else {
                    const shopBySlug = await Shop.findOne({ slug: filter.shopId }).lean();
                    if (shopBySlug) {
                        base.shop_id = shopBySlug._id;
                    }
                }
            }

            return ProductsService.page(ProductsService.buildQuery(base, filter), filter);
        }, 120);
    }

    static async search(params: SearchProductsParams): Promise<PaginatedProductsResponseDTO> {
        const q = nfcLower(typeof params.q === 'string' ? params.q : '').slice(0, 100);
        const terms = [...new Set(q.split(/\s+/).filter(Boolean))].slice(0, 8);
        const page = Math.max(1, Number(params.page) || 1);
        const n = Math.floor(Number(params.limit || params.pageSize));
        const limit = n > 0 ? Math.min(48, n) : 12;

        // Chỉ ghi lịch sử ở trang 1 với sort mặc định, tránh thổi phồng khi lọc/phân trang
        // Tìm trong một gian hàng không tính vào lịch sử/xu hướng tìm kiếm toàn sàn.
        const logId = !params.shopId && shouldLogSearch(q, page, params) ? new mongoose.Types.ObjectId() : undefined;

        const match: any = {
            status: 'PUBLISHED',
            is_hidden: { $ne: true },
            listing_status: 'ACTIVE',
            moderation_status: 'APPROVED',
        };

        const hits = q ? await findSearchHits(q) : null;
        const andConditions: any[] = hits ? [{ _id: { $in: hits.ids } }] : buildTermsMatch(terms);

        if (params.category && params.category !== 'ALL' && params.category !== 'Tất cả danh mục') {
            const rawCat = params.category.trim().normalize('NFC');
            if (/^[0-9a-fA-F]{24}$/.test(rawCat)) {
                andConditions.push({ category_ids: new mongoose.Types.ObjectId(rawCat) });
            } else {
                // Sản phẩm mới chỉ lưu category_ids; trường chuỗi `categories` là dữ liệu cũ.
                // Đổi tên/slug danh mục ra id để lọc được cả hai loại.
                const exact = new RegExp(`^${escapeRegex(rawCat)}$`, 'i');
                const cats = await Category.find({ $or: [{ name: exact }, { slug: rawCat.toLowerCase() }] }).select('_id').lean();
                andConditions.push({ $or: [
                    ...(cats.length ? [{ category_ids: { $in: cats.map((c: any) => c._id) } }] : []),
                    { categories: { $regex: escapeRegex(rawCat), $options: 'i' } },
                ] });
            }
        }

        if (params.shopId) {
            if (!mongoose.Types.ObjectId.isValid(params.shopId)) return { items: [], total: 0, page, limit, totalPages: 1 };
            match.shop_id = new mongoose.Types.ObjectId(params.shopId);
        }

        const pType = params.productType || params.craftType;
        if (pType && pType !== 'ALL') {
            match.product_type = pType;
        }

        if (params.location && params.location.trim()) {
            match.location = { $regex: escapeRegex(params.location.trim()), $options: 'i' };
        }

        if (params.rating) {
            match.average_rating = { $gte: Number(params.rating) };
            match.rating_count = { $gt: 0 };
        }

        const priceStock: any = {};
        if (params.minPrice != null && params.minPrice !== '') {
            priceStock._maxPrice = { $gte: Number(params.minPrice) };
        }
        if (params.maxPrice != null && params.maxPrice !== '') {
            priceStock._minPrice = { $lte: Number(params.maxPrice) };
        }
        if (params.inStockOnly === true || params.inStockOnly === 'true') {
            // POD in theo yêu cầu, luôn sẵn sàng phục vụ
            priceStock.$or = [{ product_type: { $ne: 'READY_TO_SHIP' } }, { _totalStock: { $gt: 0 } }];
        }

        if (params.onSale === true || params.onSale === 'true') {
            // Đang giảm giá: giá gốc người bán khai cao hơn giá bán thấp nhất hiện tại.
            priceStock.$expr = { $gt: [{ $ifNull: ['$original_price', 0] }, '$_minPrice'] };
        }

        if (andConditions.length > 0) {
            match.$and = andConditions;
        }

        const SORTS: Record<string, any> = {
            relevance:   { _relevance: -1, created_at: -1 },
            newest:      { created_at: -1 },
            price_asc:   { _minPrice: 1, created_at: -1 },
            price_desc:  { _maxPrice: -1, created_at: -1 },
            rating_desc: { _rating: -1, rating_count: -1, created_at: -1 },
            best_seller: { _sold: -1, created_at: -1 },
        };

        const sortKey = SORTS[params.sort as string] ? String(params.sort) : 'relevance';
        const [res] = await MongoProduct.aggregate(
            buildSearchPipeline({ match, q, priceStock, sort: SORTS[sortKey], withSold: sortKey === 'best_seller', page, limit, searchHits: hits ?? undefined }),
            { allowDiskUse: true }
        );

        const rawDocs = res?.items || [];
        const total = res?.total?.[0]?.n ?? 0;
        const totalPages = Math.max(1, Math.ceil(total / limit));

        if (logId) {
            SearchLog.create({
                _id: logId,
                keyword: q,
                result_count: total,
                user_id: params.userId && mongoose.Types.ObjectId.isValid(params.userId) ? new mongoose.Types.ObjectId(params.userId) : undefined
            }).catch(() => {});
        }

        const items = await ProductsService.mapMany(rawDocs);
        return { items, total, page, limit, totalPages, ...(logId && { searchLogId: logId.toString() }) };
    }

    static async suggest(queryStr?: string, userId?: string): Promise<SuggestResultDTO> {
        const q = nfcLower(typeof queryStr === 'string' ? queryStr : '').slice(0, 60);
        const norm = normalizeVi(q);
        if (!norm) {
            return { keywords: [], shops: [], categories: [] };
        }
        const terms = extractSearchTerms(q, 4);
        const qRegex = { $regex: accentInsensitive(q), $options: 'i' };
        const safeSlugQ = escapeRegex(norm.replace(/\s+/g, '-'));

        const restrictedShopIds = await Shop.find({ reputation_tier: 'RESTRICTED' }).distinct('_id');
        const prodBase: any = {
            status: 'PUBLISHED',
            is_hidden: { $ne: true },
            listing_status: 'ACTIVE',
            moderation_status: 'APPROVED',
            shop_id: { $nin: restrictedShopIds },
        };
        // Từ cuối đang gõ dở ("phong c") làm Atlas trả 0: tìm bằng các từ đã gõ xong, phraseFromTitle lọc tiếp
        const done = q.includes(' ') ? q.slice(0, q.lastIndexOf(' ')) : '';
        let atlas = await findSearchHits(q);
        if (atlas && atlas.ids.length === 0 && done) atlas = await findSearchHits(done);
        const [hits, matchingShops, matchingCategories, loggedKeywords, popularKeywords, banned] = await Promise.all([
            MongoProduct.find(
                atlas ? { ...prodBase, _id: { $in: atlas.ids.slice(0, 50) } } : { ...prodBase, $or: [{ title: qRegex }, { tags: qRegex }, { categories: qRegex }] },
                SUGGEST_PROJECTION
            )
                .sort({ rating_count: -1, created_at: -1 })
                .limit(20)
                .lean(),

            Shop.find({
                reputation_tier: { $ne: 'RESTRICTED' },
                status: { $nin: ['CLOSED', 'INACTIVE'] },
                $or: [
                    { shop_name: qRegex },
                    { slug: { $regex: '^' + safeSlugQ } }
                ]
            })
                .select('_id shop_name slug logo reputation_score reputation_tier')
                .sort({ reputation_score: -1 })
                .limit(2)
                .lean(),

            Category.find({
                is_active: true,
                $or: [
                    { name: qRegex },
                    { slug: { $regex: '^' + safeSlugQ } }
                ]
            })
                .select('_id name slug')
                .limit(3)
                .lean(),

            userId && mongoose.Types.ObjectId.isValid(userId) ? fetchLoggedKeywords(q, userId) : [],
            fetchPopularKeywords(q),
            BannedKeyword.distinct('keyword')
        ]);

        const ranked = rankSuggestions(hits, norm, terms, 20);

        return {
            keywords: buildKeywordSuggestions(q, [...loggedKeywords, ...popularKeywords], ranked.map((p: any) => p.title), banned),
            shops: matchingShops.map((s: any) => ({
                id: s._id.toString(),
                name: s.shop_name,
                slug: s.slug,
                logo: s.logo,
                reputationScore: s.reputation_score ?? 80,
                reputationTier: s.reputation_tier || 'NORMAL'
            })),
            categories: matchingCategories.map((c: any) => ({
                id: c._id.toString(),
                name: c.name,
                slug: c.slug
            }))
        };
    }

    /** Từ khoá người dùng VietCraft thật sự tìm gần đây (khác getTrendingKeywords là xu hướng thị trường). */
    static async getPopularSearches(limit = 6): Promise<string[]> {
        const n = Math.min(12, Math.max(1, Math.floor(limit) || 6));
        return cacheService.getOrSet(`vietcraft:search:popular:${n}`, async () => {
            const banned = await BannedKeyword.distinct('keyword');
            return fetchPopularSearches(n, banned as string[]);
        }, 600);
    }

    static async getTrendingKeywords(limit = 8): Promise<string[]> {
        return fetchTrendingKeywords(limit);
    }

    static async getMine(actor: ProductActor, filter?: ProductFilterQueryDTO): Promise<PaginatedProductsResponseDTO> {
        const limit = Number(filter?.limit || filter?.pageSize) || 6;

        const base: any = { is_hidden: { $ne: true } };
        if (normalizeRole(actor.role) !== 'admin') {
            const shop = await Shop.findOne({ owner_id: new mongoose.Types.ObjectId(actor.id) }).lean();
            if (!shop) return { items: [], total: 0, page: 1, limit, totalPages: 0 };
            base.shop_id = shop._id;
        }

        return ProductsService.page(ProductsService.buildQuery(base, filter), filter);
    }

    static async getById(id: string, opts: { includeHidden?: boolean } = {}): Promise<ProductItemResponseDTO> {
        if (!mongoose.Types.ObjectId.isValid(id)) throw new Error('Không tìm thấy sản phẩm.');

        const fetchProduct = async () => {
            const query: any = opts.includeHidden
                ? { _id: new mongoose.Types.ObjectId(id) }
                : { _id: new mongoose.Types.ObjectId(id), ...PUBLIC_QUERY };

            const mp = await MongoProduct.findOne(query).lean();
            if (!mp) throw new Error('Không tìm thấy sản phẩm.');

            const [variants, shop, sold, productRating, shopRatings] = await Promise.all([
                MongoVariant.find({ product_id: mp._id }).lean(),
                Shop.findById(mp.shop_id).lean(),
                getSoldCounts([mp._id]),
                liveProductRating(mp._id),
                mp.shop_id ? ShopService.liveRatings([mp.shop_id]) : Promise.resolve(new Map()),
            ]);
            const dto: any = mapToProductItemResponse(mp, variants, shop, sold.get(mp._id.toString()) ?? 0);
            // Điểm tính thẳng từ reviews để khớp phần "Đánh giá sản phẩm" và trang shop;
            // trường lưu sẵn trên products/shops chỉ dùng cho danh sách và có thể lệch.
            dto.rating = productRating.ratingCount > 0 ? productRating.averageRating : 0;
            dto.ratingCount = productRating.ratingCount;
            if (dto.shopInfo && shop) {
                const sr = shopRatings.get(String(shop._id)) ?? { averageRating: 0, ratingCount: 0 };
                dto.shopInfo = { ...dto.shopInfo, rating: sr.averageRating, ratingCount: sr.ratingCount, returnPolicy: shop.return_policy || '' };
            }
            dto.returnWindowDays = Math.round(R06_DELIVERED_WINDOW_HOURS / 24);
            return dto;
        };

        if (opts.includeHidden) {
            return fetchProduct();
        }

        const cacheKey = `vietcraft:products:detail:${id}`;
        return cacheService.getOrSet(cacheKey, fetchProduct, 300);
    }

    public static async sanitizeImages(images: string[]): Promise<string[]> {
        if (!Array.isArray(images) || images.length === 0) return [];
        const result: string[] = [];
        for (const img of images) {
            if (img && typeof img === 'string' && img.startsWith('data:image')) {
                if (isCloudinaryEnabled()) {
                    try {
                        const uploaded = await uploadImage(img, { folder: 'products' });
                        result.push(uploaded.url);
                        continue;
                    } catch (e: any) {
                        logger.warn('Failed to auto-upload base64 image to Cloudinary: ' + e.message);
                    }
                }
            }
            if (img && typeof img === 'string' && isAcceptableImageUrl(img)) {
                result.push(img);
            } else if (img) {
                logger.warn(`[PRODUCT] Bỏ ảnh có URL không hợp lệ: ${String(img).slice(0, 60)}`);
            }
        }
        return result;
    }

    static async getByIds(ids: (string | mongoose.Types.ObjectId)[]): Promise<ProductItemResponseDTO[]> {
        if (!ids || ids.length === 0) return [];
        const validIds = ids
            .filter(id => mongoose.Types.ObjectId.isValid(id.toString()))
            .map(id => typeof id === 'string' ? new mongoose.Types.ObjectId(id) : id);
        if (validIds.length === 0) return [];
        const docs = await MongoProduct.find({ _id: { $in: validIds } }).lean();
        return this.mapMany(docs);
    }

    static async getRelated(id: string, category?: string, limit = 4): Promise<ProductItemResponseDTO[]> {
        if (!mongoose.Types.ObjectId.isValid(id)) return [];
        const cacheKey = `vietcraft:products:related:${id}:${category || 'auto'}:${limit}`;
        return cacheService.getOrSet(cacheKey, () => RecommendService.related(id, category, limit), 600);
    }

    static async getFeaturedShops(): Promise<any[]> {
        return cacheService.getOrSet('vietcraft:shops:featured', async () => {
            // Công thức IMDb: WR = (C*m + n*avg)/(C + n), m = điểm chung của sàn, C = số lượt tối thiểu.
            // Shop đủ C lượt xếp trước; shop ít lượt chỉ lấp chỗ trống, sau đó tới shop chưa có đánh giá (theo số sản phẩm).
            const LIMIT = 5;
            const MIN_REVIEWS = 3;
            const reviews = mongoose.connection.collection('reviews');
            const match = { $match: { is_reported: { $ne: true } } };
            const [all] = await reviews.aggregate([match, { $group: { _id: null, m: { $avg: '$rating' } } }]).toArray();
            const m = all?.m ?? 0;
            const rated = await reviews.aggregate([
                match,
                { $group: { _id: '$shop_id', avg: { $avg: '$rating' }, n: { $sum: 1 } } },
                { $addFields: {
                    eligible: { $gte: ['$n', MIN_REVIEWS] },
                    score: { $divide: [{ $add: [MIN_REVIEWS * m, { $multiply: ['$n', '$avg'] }] }, { $add: [MIN_REVIEWS, '$n'] }] },
                } },
                { $sort: { eligible: -1, score: -1, n: -1 } },
                { $limit: LIMIT * 4 },
            ]).toArray();
            const select = 'shop_name slug logo banner description listing_count';
            // Chỉ shop đang hoạt động mới được quảng bá cho khách (shop đóng/chờ duyệt không có hàng để mua).
            const active = { status: 'ACTIVE' };
            const ratedShops = await Shop.find({ ...active, _id: { $in: rated.map(r => r._id) } }).select(select).lean();
            const byId = new Map(ratedShops.map(s => [String(s._id), s]));
            const top = rated
                .filter(r => byId.has(String(r._id)))
                .slice(0, LIMIT)
                .map(r => ({ ...byId.get(String(r._id)), average_rating: Number(r.avg.toFixed(1)), rating_count: r.n }));
            if (top.length < LIMIT) {
                const rest = await Shop.find({ ...active, _id: { $nin: rated.map(r => r._id) } })
                    .select(select).sort({ listing_count: -1 }).limit(LIMIT - top.length).lean();
                top.push(...rest.map(s => ({ ...s, average_rating: 0, rating_count: 0 })));
            }
            const counts = await MongoProduct.aggregate([
                { $match: { ...PUBLIC_QUERY, shop_id: { $in: top.map((s: any) => s._id) } } },
                { $group: { _id: '$shop_id', n: { $sum: 1 } } },
            ]);
            const countBy = new Map(counts.map(c => [String(c._id), c.n as number]));
            return top.map((s: any) => ({ ...s, listing_count: countBy.get(String(s._id)) ?? 0 }));
        }, 600);
    }

    private static async createStructured(sellerId: string, payload: any): Promise<ProductItemResponseDTO> {

        const data = await ProductsService.validate({ ...payload, _sellerId: sellerId });
        const shop = await ProductsService.resolveShop(sellerId);
        const slug = await ProductsService.uniqueSlug(data.title);

        const proposed = await ProductsService.resolveProposedTags(data.newTagNames, sellerId);
        const allTags = [...data.tagDocs, ...proposed.docs];

        let images = data.images;
        let variantsToWrite: VariantInput[] = data.variants;
        let podFields: any = {};
        if (data.isPod && data.blank) {
            const hasPicked = Array.isArray(payload.images) && payload.images.length > 0;
            const built = await ProductsService.buildPodArtifacts(
                data.blank, data.podVariants!, data.designPlacements!, data.category?._id?.toString() ?? null,
                !hasPicked, ProductsService.cleanColorImages(payload.colorImages, payload.images),
            );
            images = (Array.isArray(payload.images) && payload.images.length > 0)
                ? payload.images
                : built.images;
            variantsToWrite = built.variants;
            podFields = {
                product_type: 'POD_TEMPLATE',
                customization_type: 'ONLINE_MOCKUP',
                blank_id: payload.blankId,
                printer_id: payload.printerId || (data.blank as any)?.printer_id || shop.printer_partner?.printer_id,
                printer_name: payload.printerName || (data.blank as any)?.printer_name || shop.printer_partner?.printer_name || 'Xưởng in đối tác',
                design_placements: data.designPlacements!.map((p: any) => ({
                    ...p,
                    design_id: p.design_id ? new mongoose.Types.ObjectId(p.design_id) : undefined,
                    layers: (p.layers || []).map((l: any) => l.type === 'image' && l.design_id
                        ? { ...l, design_id: new mongoose.Types.ObjectId(l.design_id) }
                        : l),
                })),
            };
        }

        if (payload.thumbnail && images.includes(payload.thumbnail)) {
            images = [payload.thumbnail, ...images.filter((img: string) => img !== payload.thumbnail)];
        }
        images = await ProductsService.sanitizeImages(images);

        const sourceIdeaId = typeof (payload.source_idea_id ?? payload.sourceIdeaId) === 'string'
            ? String(payload.source_idea_id ?? payload.sourceIdeaId).trim().slice(0, 120) || undefined
            : undefined;

        const mp = await MongoProduct.create({
            shop_id: shop._id,
            shipping_profile_id: new mongoose.Types.ObjectId(),
            title: data.title,
            slug,
            description: data.description,
            product_type: data.isPod ? 'POD_TEMPLATE' : (data.usesPrintify ? 'POD_TEMPLATE' : 'READY_TO_SHIP'),
            allow_customization: false,
            images,
            categories: [data.category.name],
            category_ids: [data.category._id],
            tags: allTags.map(t => t.name),
            materials: normalizeMaterials(payload.materials),
            tag_ids: allTags.map(t => t._id),
            weight_g: payload.weight_g ?? 500,
            dimensions_cm: payload.dimensions_cm ?? { length: 10, width: 10, height: 10 },
            status: 'PUBLISHED',
            listing_status: 'ACTIVE',
            moderation_status: 'APPROVED',
            ...(sourceIdeaId ? { source_idea_id: sourceIdeaId } : {}),
            ...podFields,
        });

        await ProductsService.writeVariants(mp._id, variantsToWrite);
        if (allTags.length) {
            await Tag.updateMany({ _id: { $in: allTags.map(t => t._id) } }, { $inc: { product_count: 1 } });
        }

        await Shop.updateOne({ _id: shop._id }, { $inc: { listing_count: 1 } });
        await ProductsService.invalidateProductCache(mp._id.toString());
        logger.info(`Created new product (structured): ${mp._id} (${mp.title}) | category="${data.category?.name}" (${data.category?._id}) | tags=${allTags.length}`);
        return ProductsService.getById(mp._id.toString(), { includeHidden: true });
    }


    private static async resolveFlatCatalog(
        payload: { categoryId?: string; tagIds?: string[]; newTagNames?: string[] },
        sellerId: string,
        opts: { required: boolean }
    ): Promise<{ category?: { _id: mongoose.Types.ObjectId; name: string }; tags?: { _id: mongoose.Types.ObjectId; name: string }[] }> {
        const errors: string[] = [];
        const out: { category?: any; tags?: any[] } = {};

        const hasCategory = payload.categoryId !== undefined;
        if (opts.required || hasCategory) {
            if (!payload.categoryId || !mongoose.Types.ObjectId.isValid(payload.categoryId)) {
                errors.push('Vui lòng chọn danh mục');
            } else {
                const category: any = await Category.findById(payload.categoryId).lean();
                if (!category) errors.push('Danh mục không tồn tại');
                else if (category.is_active === false) errors.push('Danh mục đã bị ẩn, vui lòng chọn danh mục khác');
                else out.category = { _id: category._id, name: category.name };
            }
        }

        const hasTags = payload.tagIds !== undefined || payload.newTagNames !== undefined;
        if (opts.required || hasTags) {
            const rawIds = Array.isArray(payload.tagIds) ? payload.tagIds : [];
            const validIds = rawIds.filter(t => mongoose.Types.ObjectId.isValid(t));
            if (validIds.length !== rawIds.length) errors.push('Có thẻ không hợp lệ');

            const docs = await Tag.find({ _id: { $in: validIds } }).lean();
            if (docs.length !== validIds.length) errors.push('Có thẻ không tồn tại');

            const names = Array.isArray(payload.newTagNames)
                ? payload.newTagNames.map((n: any) => String(n || '').trim()).filter(Boolean)
                : [];
            const proposed = names.length
                ? await ProductsService.resolveProposedTags(names, sellerId)
                : { docs: [], proposed: 0 };

            const all = [...docs.map((t: any) => ({ _id: t._id, name: t.name })), ...proposed.docs];

            if (all.length === 0) errors.push('Vui lòng chọn ít nhất 1 thẻ');
            out.tags = all;
        }

        if (errors.length) throw new ValidationError(errors);
        return out;
    }


    private static async createSimple(sellerId: string, payload: ProductFormDataDTO): Promise<ProductItemResponseDTO> {
        const title = String(payload.title || '').trim();
        if (!title) throw new ValidationError(['Tên sản phẩm là bắt buộc']);

        const basePrice = Number(payload.price) || 0;
        if (basePrice <= 0) throw new ValidationError(['Giá bán phải lớn hơn 0']);

        const totalStock = Number(payload.stock) || 0;
        if (totalStock < 0) throw new ValidationError(['Tồn kho không được âm']);
        const skus = payload.skus !== undefined ? ProductsService.normalizeSkus(payload.skus) : null;
        const catalog = await ProductsService.resolveFlatCatalog(payload, sellerId, { required: true });
        const tags = catalog.tags || [];

        const shop = await ProductsService.resolveShop(sellerId);
        const slug = await ProductsService.uniqueSlug(title);

        let rawImages = payload.images && payload.images.length > 0
            ? [...payload.images]
            : (payload.thumbnail ? [payload.thumbnail] : []);
        const targetCover = payload.thumbnail || rawImages[0];
        if (targetCover && rawImages.includes(targetCover)) {
            rawImages = [targetCover, ...rawImages.filter(img => img !== targetCover)];
        }
        const images = await ProductsService.sanitizeImages(rawImages);

        const rawSourceIdea = (payload as any).source_idea_id ?? (payload as any).sourceIdeaId;
        const sourceIdeaId = typeof rawSourceIdea === 'string'
            ? rawSourceIdea.trim().slice(0, 120) || undefined
            : undefined;

        const mp = await MongoProduct.create({
            shop_id: shop._id,
            shipping_profile_id: new mongoose.Types.ObjectId(),
            title,
            slug,
            description: payload.description || title,
            product_type: 'READY_TO_SHIP',
            allow_customization: false,
            images,
            categories: [catalog.category!.name],
            category_ids: [catalog.category!._id],
            tags: tags.map(t => t.name),
            materials: normalizeMaterials(payload.materials),
            tag_ids: tags.map(t => t._id),
            weight_g: 500,
            dimensions_cm: { length: 10, width: 10, height: 10 },
            location: payload.location,
            display_rank: payload.rank ?? 1,
            original_price: payload.originalPrice,
            status: 'PUBLISHED',
            listing_status: payload.status === 'OUT_OF_STOCK' ? 'ACTIVE' : (payload.status || 'ACTIVE'),
            moderation_status: 'APPROVED',
            ...(sourceIdeaId ? { source_idea_id: sourceIdeaId } : {}),
        });

        const baseSku = payload.sku || `VC-PRD-${mp._id.toString().substring(18).toUpperCase()}`;
        // Giá người bán nhập là giá họ nhận; niêm yết lên sàn là giá đó cộng hoa hồng.
        // Mức hoa hồng tra theo danh mục chính + loại sản phẩm, không phải mức phẳng của sàn.
        const commissionPercent = await CommissionSetting.resolvePercent(catalog.category!._id.toString(), 'READY_TO_SHIP');
        const listPrice = withCommission(basePrice, commissionPercent);
        if (skus) {
            await ProductsService.writeSkus(mp._id, skus, baseSku, commissionPercent);
        } else {
            await ProductsService.writeVariants(
                mp._id,
                ProductsService.colorsToVariants(payload.colors, baseSku, totalStock, listPrice, payload.sizes)
            );
        }
        if (tags.length) {
            await Tag.updateMany({ _id: { $in: tags.map(t => t._id) } }, { $inc: { product_count: 1 } });
        }
        await Shop.updateOne({ _id: shop._id }, { $inc: { listing_count: 1 } });
        await ProductsService.invalidateProductCache(mp._id.toString());
        logger.info(`Created new product: ${mp._id} (${mp.title}) | category="${catalog.category!.name}" (${catalog.category!._id}) | tags=${tags.length}`);
        return ProductsService.getById(mp._id.toString(), { includeHidden: true });
    }


    /**
     * `listPrice` là giá niêm yết đã cộng hoa hồng sàn.
     * Hỗ trợ tạo biến thể theo bảng size cho sản phẩm áo quần/thời trang.
     */
    private static colorsToVariants(
        colors: ProductColorVariantDTO[] | undefined,
        baseSku: string,
        totalStock: number,
        listPrice: number,
        sizes?: string[]
    ): VariantInput[] {
        const validSizes = (sizes || []).map(s => String(s || '').trim()).filter(Boolean);
        const validColors = (colors || []).filter(c => c && c.name && c.name.trim());

        // Trường hợp 1: Có cả danh sách màu và danh sách size -> tổ hợp màu x size
        if (validColors.length > 0 && validSizes.length > 0) {
            const totalCombos = validColors.length * validSizes.length;
            const perVariant = Math.max(0, Math.floor(totalStock / totalCombos));
            const list: VariantInput[] = [];
            let count = 0;
            for (let cIdx = 0; cIdx < validColors.length; cIdx++) {
                const c = validColors[cIdx];
                for (let sIdx = 0; sIdx < validSizes.length; sIdx++) {
                    const s = validSizes[sIdx];
                    count++;
                    const isLast = count === totalCombos;
                    list.push({
                        sku: `${baseSku}-${cIdx + 1}-${s}`,
                        color: c.name,
                        size: s,
                        mockup_image: c.hex,
                        price: listPrice,
                        stock: isLast ? totalStock - perVariant * (totalCombos - 1) : perVariant,
                    });
                }
            }
            return list;
        }

        // Trường hợp 2: Chỉ có size (không có màu tùy chỉnh)
        if (validSizes.length > 0) {
            const perVariant = Math.max(0, Math.floor(totalStock / validSizes.length));
            return validSizes.map((s, i) => ({
                sku: `${baseSku}-${s}`,
                size: s,
                color: validColors[0]?.name || 'Tiêu chuẩn',
                mockup_image: validColors[0]?.hex || '#5C4033',
                price: listPrice,
                stock: i === validSizes.length - 1 ? totalStock - perVariant * (validSizes.length - 1) : perVariant,
            }));
        }

        // Trường hợp 3: Chỉ có màu, không chọn size
        if (validColors.length > 0) {
            const perColor = Math.max(0, Math.floor(totalStock / validColors.length));
            return validColors.map((c, i) => ({
                sku: `${baseSku}-${i + 1}`,
                color: c.name,
                mockup_image: c.hex,
                price: listPrice,
                stock: i === validColors.length - 1 ? totalStock - perColor * (validColors.length - 1) : perColor,
            }));
        }

        // Trường hợp 4: Không màu, không size
        return [{
            sku: baseSku,
            color: 'Tự nhiên',
            price: listPrice,
            stock: totalStock,
        }];
    }


    private static syncHealth(productId: string, shopId: string): void {
        AiGatewayService.call({ method: 'POST', path: `/api/analytics/listings/${productId}/sync`, shopId })
            .then(res => {
                if (res.status >= 400 || res.body?.meta?.status === 'insufficient_data') {
                    logger.warn(`AI health sync failed for product ${productId}: HTTP ${res.status} ${res.body?.meta?.reason ?? res.body?.error ?? ''}`);
                }
            })
            .catch(err => logger.warn(`AI health sync failed for product ${productId}: ${err?.message}`));
    }

    static async create(sellerId: string, payload: any): Promise<ProductItemResponseDTO> {
        const isStructured = payload?.blankId !== undefined
            || Array.isArray(payload?.designPlacements)
            || Array.isArray(payload?.variants);
        const result = await (isStructured
            ? ProductsService.createStructured(sellerId, payload)
            : ProductsService.createSimple(sellerId, payload as ProductFormDataDTO));
        if (result?.id) {
            ProductsService.syncHealth(String(result.id), String(result.shopInfo?.id || result.sellerId || ''));
        }
        return result;
    }

    /**
     * Mức hoa hồng áp cho một sản phẩm ĐÃ LƯU, tra theo danh mục chính và loại của nó.
     * Dùng ở đường sửa, nơi chỉ còn document chứ không còn payload gốc.
     */
    private static async resolveProductCommission(mp: any): Promise<number> {
        const categoryId = mp?.category_ids?.[0] ? String(mp.category_ids[0]) : null;
        return CommissionSetting.resolvePercent(categoryId, mp?.product_type || 'READY_TO_SHIP');
    }

    private static async buildPodArtifacts(
        blank: Blank,
        podVariants: { sku: string; color?: string; size?: string; material?: string; base_cost?: number; markup: number; stock: number }[],
        placements: any[],
        /** Danh mục chính của sản phẩm — quyết định mức hoa hồng áp cho biến thể POD. */
        categoryId: string | null,
        /** false khi người bán đã chọn ảnh ở bước xem trước: khỏi render lại. */
        renderImages = true,
        /** Ảnh mockup người bán chọn cho từng màu -> gắn vào biến thể để khách chọn màu thấy đúng ảnh. */
        colorImages: Record<string, string> = {}
    ): Promise<{ images: string[]; variants: VariantInput[] }> {

        const ids = new Set<string>();
        for (const p of placements) {
            if (p.design_id) ids.add(String(p.design_id));
            for (const l of (p.layers || [])) if (l.type === 'image' && l.design_id) ids.add(String(l.design_id));
        }
        const validIds = [...ids].filter(id => mongoose.Types.ObjectId.isValid(id));
        const designs = validIds.length > 0
            ? await Design.find({ _id: { $in: validIds.map(id => new mongoose.Types.ObjectId(id)) } }).lean()
            : [];
        const designUrl = (id: string) => designs.find(d => d._id.toString() === String(id))?.file_url;

        const mockups: string[] = [];
        if (renderImages) {
            const renderPlacements = ProductsService.toRenderPlacements(blank, placements, l => designUrl(l.design_id));
            if (renderPlacements.length) {
                const [first] = await renderColorMockups(renderPlacements, ProductsService.blankRenderColors(blank, []).slice(0, 1));
                mockups.push(...(first?.images || []).map(i => i.url));
            }
            // Dữ liệu cũ chỉ có 1 thiết kế đơn (không layers)
            for (const p of placements) {
                if (Array.isArray(p.layers) && p.layers.length) continue;
                const url = p.design_id ? designUrl(p.design_id) : undefined;
                if (!url) continue;
                const area = blank.print_areas?.find(a => a.key === p.print_area_key) || null;
                const blankImage = (typeof area?.image === 'string' && area.image.trim()) ? area.image : blank.default_image;
                mockups.push(await generateMockup(blankImage, url, area, { x: p.x, y: p.y, scale: p.scale, rotation: p.rotation }));
            }
        }
        const images = mockups.length ? mockups : [blank.default_image];

        // Người bán nhận tiền phôi + markup; hoa hồng sàn cộng thêm lên giá niêm yết.
        const commissionPercent = await CommissionSetting.resolvePercent(categoryId, 'POD_TEMPLATE');
        const variants: VariantInput[] = podVariants.map(pv => {
            const vari = blank.variations?.find(v => v.sku === pv.sku);
            const baseCost = pv.base_cost ?? vari?.base_cost ?? 50000;
            return {
                sku: pv.sku,
                color: pv.color || vari?.color || 'Màu mặc định',
                ...(colorImages[(pv.color || vari?.color || '').trim()] ? { mockup_image: colorImages[(pv.color || vari?.color || '').trim()] } : {}),
                size: pv.size || vari?.size || 'Freesize',
                material: pv.material || vari?.material || (blank as any)?.material || 'Cotton',
                base_cost: baseCost,
                price: withCommission(baseCost + pv.markup, commissionPercent),
                stock: pv.stock,
            };
        });
        return { images, variants };
    }

    /** Ảnh mockup theo màu người bán gửi lên: { "Đen": url }. Chỉ nhận chuỗi, tối đa 50 màu. */
    private static cleanColorImages(raw: unknown, allowed: unknown): Record<string, string> {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        // Chỉ nhận ảnh nằm trong bộ ảnh sản phẩm người bán đã chọn, không nhận URL tuỳ ý
        const allowedSet = new Set(Array.isArray(allowed) ? allowed.filter(x => typeof x === 'string') : []);
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 50)) {
            if (k.trim() && typeof v === 'string' && allowedSet.has(v)) out[k.trim()] = v;
        }
        return out;
    }

    /** Các màu khác nhau của phôi, kèm mã màu và ảnh thật theo mặt in do xưởng khai báo. */
    private static blankRenderColors(blank: Blank, requested: { color?: string; color_hex?: string }[]): RenderColor[] {
        const fromBlank = (blank.variations || []).map(v => ({ color: v.color || 'Mặc định', color_hex: v.color_hex }));
        const source = requested.length ? requested : fromBlank;
        const seen = new Set<string>();
        const out: RenderColor[] = [];
        for (const item of source) {
            const name = (item.color || 'Mặc định').trim();
            if (!name || seen.has(name)) continue;
            seen.add(name);
            // Mã màu theo khai báo của xưởng; mã client gửi chỉ dùng khi xưởng không có
            const printerHex = (blank.variations || []).find(v => (v.color || '').trim() === name)?.color_hex;
            const photoByArea: Record<string, string> = {};
            for (const ci of blank.color_images || []) {
                if ((ci.color || '').trim() === name && ci.area_key && ci.image) photoByArea[ci.area_key] = ci.image;
            }
            out.push({ color: name, hex: printerHex || item.color_hex, photoByArea });
        }
        return out;
    }

    /** Placement từ client -> đầu vào bộ render (vùng in, ảnh phôi, mask, layers đã có URL thiết kế). */
    private static toRenderPlacements(
        blank: Blank,
        designPlacements: any[],
        designUrlOf: (layer: any) => string | undefined,
    ): RenderPlacement[] {
        const out: RenderPlacement[] = [];
        for (const p of (designPlacements || [])) {
            if (!Array.isArray(p.layers) || !p.layers.length) continue;
            const area = blank.print_areas?.find(a => a.key === p.print_area_key) || null;
            const baseImage = (typeof area?.image === 'string' && area.image.trim()) ? area.image : blank.default_image;
            if (!baseImage) continue;
            const layers = p.layers
                .map((l: any) => l.type === 'image' ? { ...l, designUrl: designUrlOf(l) } : l)
                .filter((l: any) => l.type !== 'image' || l.designUrl);
            if (!layers.length) continue;
            const box = {
                x: Number(p.area?.x ?? area?.x ?? 200),
                y: Number(p.area?.y ?? area?.y ?? 200),
                width: Number(p.area?.width ?? area?.width ?? 400),
                height: Number(p.area?.height ?? area?.height ?? 400),
            };
            const surface: 'flat' | 'wrap' = area?.surface === 'wrap' ? 'wrap' : 'flat';
            out.push({
                areaKey: p.print_area_key,
                label: area?.label,
                baseImage,
                maskImage: area?.mask_image,
                maskStatus: area?.mask_status,
                surface,
                box,
                wrap: surface === 'wrap' ? {
                    ...box,
                    template_w: area?.template_w || 2475,
                    template_h: area?.template_h || 1155,
                    arc: area?.arc || 1.35,
                } : undefined,
                layers,
            });
        }
        return out;
    }

    static async previewMockups(
        sellerId: string,
        blankId: string,
        designPlacements: any[],
        options?: { colors?: { color?: string; color_hex?: string }[] }
    ): Promise<{ images: string[]; byColor: (RenderedColor & { image_urls: string[] })[] }> {
        if (!blankId) throw new ValidationError(['thiếu blankId']);
        const blank = await BlankClient.getBlank(blankId, sellerId);
        if (!blank) throw new ValidationError(['phôi không tồn tại']);
        if (!Array.isArray(designPlacements) || designPlacements.length > 10) throw new ValidationError(['vị trí in không hợp lệ']);

        const ids = new Set<string>();
        for (const p of designPlacements) {
            for (const l of (p.layers || [])) if (l.type === 'image' && l.design_id) ids.add(String(l.design_id));
        }
        const validIds = [...ids].filter(id => mongoose.Types.ObjectId.isValid(id));
        // Chỉ dùng thiết kế của chính người bán (không nhận URL tuỳ ý từ client)
        const designs = validIds.length > 0 && mongoose.Types.ObjectId.isValid(sellerId)
            ? await Design.find({
                _id: { $in: validIds.map(id => new mongoose.Types.ObjectId(id)) },
                seller_id: new mongoose.Types.ObjectId(sellerId),
            }).lean()
            : [];
        const ownedUrl = (l: any) => designs.find(d => d._id.toString() === String(l.design_id))?.file_url;

        const placements = ProductsService.toRenderPlacements(blank, designPlacements, ownedUrl);
        if (!placements.length) throw new ValidationError(['chưa có thiết kế nào trên phôi']);

        const requested = Array.isArray(options?.colors) ? options!.colors.slice(0, 40) : [];
        const rendered = await renderColorMockups(placements, ProductsService.blankRenderColors(blank, requested));
        const byColor = rendered.map(c => ({ ...c, image_urls: c.images.map(i => i.url) }));
        return { images: byColor.flatMap(c => c.image_urls), byColor };
    }


    private static async updateStructured(mp: any, actor: ProductActor, payload: any): Promise<ProductItemResponseDTO> {
        const id = mp._id.toString();
        for (const forbidden of ['sellerId', 'shop_id', 'shopId', 'status', 'owner_id']) {
            if (payload[forbidden] !== undefined) {
                throw new ForbiddenError(`Field "${forbidden}" cannot be changed via update`);
            }
        }

        const data = await ProductsService.validate(payload, { partial: true, sellerId: mp.seller_id?.toString() || actor.id });

        if (payload.title !== undefined) {
            mp.title = data.title;
            mp.slug = await ProductsService.uniqueSlug(data.title, id);
        }
        if (payload.description !== undefined) mp.description = data.description;
        if (payload.images !== undefined) {
            let imgs = [...data.images];
            const targetCover = payload.thumbnail || imgs[0];
            if (targetCover && imgs.includes(targetCover)) {
                imgs = [targetCover, ...imgs.filter(img => img !== targetCover)];
            }
            mp.images = await ProductsService.sanitizeImages(imgs);
        } else if (payload.thumbnail && Array.isArray(mp.images) && mp.images.includes(payload.thumbnail)) {
            mp.images = [payload.thumbnail, ...mp.images.filter((img: string) => img !== payload.thumbnail)];
        }
        if (payload.materials !== undefined) mp.materials = normalizeMaterials(payload.materials);
        if (payload.categoryId !== undefined && data.category) {
            mp.categories = [data.category.name];
            mp.category_ids = [data.category._id];
        }
        if (payload.tagIds !== undefined || payload.newTagNames !== undefined) {
            const proposed = await ProductsService.resolveProposedTags(data.newTagNames, actor.id);
            const allTags = [...data.tagDocs, ...proposed.docs];
            const oldIds = (mp.tag_ids || []).map((t: any) => t.toString());
            const newIds = allTags.map(t => t._id.toString());
            mp.tags = allTags.map(t => t.name);
            mp.tag_ids = allTags.map(t => t._id) as any;
            const added = newIds.filter(x => !oldIds.includes(x));
            const removed = oldIds.filter((x: string) => !newIds.includes(x));
            if (added.length) await Tag.updateMany({ _id: { $in: added } }, { $inc: { product_count: 1 } });
            if (removed.length) await Tag.updateMany({ _id: { $in: removed } }, { $inc: { product_count: -1 } });
        }
        await mp.save();

        if (payload.variants !== undefined || payload.price !== undefined) {
            await ProductsService.writeVariants(mp._id, data.variants);
        }
        return ProductsService.getById(id, { includeHidden: true });
    }

    private static async updateSimple(mp: any, actor: ProductActor, payload: Partial<ProductFormDataDTO>): Promise<ProductItemResponseDTO> {
        const skus = payload.skus !== undefined ? ProductsService.normalizeSkus(payload.skus) : null;
        if (payload.price !== undefined) {
            const basePrice = Number(payload.price);
            if (isNaN(basePrice) || basePrice <= 0) {
                throw new ValidationError(['Giá bán phải lớn hơn 0']);
            }
        }
        if (payload.stock !== undefined) {
            const totalStock = Number(payload.stock);
            if (isNaN(totalStock) || totalStock < 0) {
                throw new ValidationError(['Tồn kho không được âm']);
            }
        }

        const catalog = await ProductsService.resolveFlatCatalog(payload, actor.id, { required: false });

        if (catalog.category) {
            mp.categories = [catalog.category.name];
            mp.category_ids = [catalog.category._id];
        }
        if (catalog.tags) {
            const oldIds = (mp.tag_ids || []).map((t: any) => t.toString());
            const newIds = catalog.tags.map(t => t._id.toString());
            mp.tags = catalog.tags.map(t => t.name);
            mp.tag_ids = catalog.tags.map(t => t._id) as any;
            const added = newIds.filter(x => !oldIds.includes(x));
            const removed = oldIds.filter((x: string) => !newIds.includes(x));
            if (added.length) await Tag.updateMany({ _id: { $in: added } }, { $inc: { product_count: 1 } });
            if (removed.length) await Tag.updateMany({ _id: { $in: removed } }, { $inc: { product_count: -1 } });
        }

        if (payload.title !== undefined) {
            mp.title = payload.title;
            mp.slug = await ProductsService.uniqueSlug(payload.title, mp._id.toString());
        }
        if (payload.description !== undefined) mp.description = payload.description;
        if (payload.materials !== undefined) mp.materials = normalizeMaterials(payload.materials);
        if (!catalog.category && payload.category !== undefined) mp.categories = [payload.category];
        if (payload.location !== undefined) mp.location = payload.location;
        if (payload.rank !== undefined) mp.display_rank = payload.rank;
        if (payload.originalPrice !== undefined) mp.original_price = payload.originalPrice;
        if (payload.status !== undefined) {
            mp.listing_status = payload.status === 'OUT_OF_STOCK' ? 'ACTIVE' : payload.status;
        }
        if (payload.images && payload.images.length > 0) {
            let rawImages = [...payload.images];
            const targetCover = payload.thumbnail || rawImages[0];
            if (targetCover && rawImages.includes(targetCover)) {
                rawImages = [targetCover, ...rawImages.filter(img => img !== targetCover)];
            }
            mp.images = await ProductsService.sanitizeImages(rawImages);
        } else if (payload.thumbnail) {
            if (Array.isArray(mp.images) && mp.images.includes(payload.thumbnail)) {
                mp.images = [payload.thumbnail, ...mp.images.filter((img: string) => img !== payload.thumbnail)];
            } else {
                mp.images = await ProductsService.sanitizeImages([payload.thumbnail]);
            }
        }
        if (!skus && ((payload.colors && payload.colors.length > 0) || (payload.sizes && payload.sizes.length > 0))) {
            mp.variant_mode = undefined; // quay về kiểu màu + chia đều kho
        }
        await mp.save();

        if (skus) {
            const baseSku = payload.sku || `VC-PRD-${mp._id.toString().substring(18).toUpperCase()}`;
            await ProductsService.writeSkus(mp._id, skus, baseSku, await ProductsService.resolveProductCommission(mp));
        } else if ((payload.colors && payload.colors.length > 0) || (payload.sizes && payload.sizes.length > 0)) {
            const existing = await MongoVariant.find({ product_id: mp._id }).lean();
            const baseSku = payload.sku || existing[0]?.sku?.replace(/-\d+$/, '') || `VC-PRD-${mp._id.toString().substring(18).toUpperCase()}`;
            const totalStock = payload.stock !== undefined
                ? Number(payload.stock)
                : existing.reduce((sum, v) => sum + (Number(v.stock_quantity) || 0), 0);

            // `payload.price` là giá người bán NHẬN, còn giá trong DB là giá NIÊM YẾT (đã gồm
            // hoa hồng). Sửa màu/size mà không nhập giá thì giữ nguyên giá niêm yết từng đồng.
            const listPrice = payload.price !== undefined
                ? withCommission(Number(payload.price), await ProductsService.resolveProductCommission(mp))
                : parseFloat(existing[0]?.retail_price?.toString() || '0');
            const oldCost = new Map(existing.map(v => [`${v.color}|${v.size || ''}`, Number(v.base_cost?.toString() || 0)]));
            await ProductsService.writeVariants(
                mp._id,
                ProductsService.colorsToVariants(payload.colors, baseSku, totalStock, listPrice, payload.sizes)
                    .map(v => ({ ...v, base_cost: oldCost.get(`${v.color}|${v.size || ''}`) ?? 0 }))
            );
        } else {
            const updates: any = {};
            if (payload.price !== undefined) {
                const netPrice = Number(payload.price);
                const grossPrice = withCommission(netPrice, await ProductsService.resolveProductCommission(mp));
                updates.retail_price = mongoose.Types.Decimal128.fromString(grossPrice.toString());
                if ((payload as any).base_cost !== undefined) {
                    updates.base_cost = mongoose.Types.Decimal128.fromString(Number((payload as any).base_cost || 0).toFixed(0));
                }
            }
            if (payload.stock !== undefined) updates.stock_quantity = Number(payload.stock);
            if (payload.sku !== undefined) updates.sku = payload.sku;
            if (Object.keys(updates).length > 0) {
                await MongoVariant.updateMany({ product_id: mp._id }, updates);
            }
        }

        logger.info(`Updated product: ${mp._id} (${mp.title})`);
        return ProductsService.getById(mp._id.toString(), { includeHidden: true });
    }

    static async update(id: string, actor: ProductActor, payload: any): Promise<ProductItemResponseDTO> {
        if (!mongoose.Types.ObjectId.isValid(id)) throw new Error('Không tìm thấy sản phẩm cần cập nhật.');
        const mp = await MongoProduct.findById(id);
        if (!mp) throw new Error('Không tìm thấy sản phẩm cần cập nhật.');
        await ProductsService.assertOwnership(mp, actor);

        const isStructured = payload?.blankId !== undefined
            || Array.isArray(payload?.designPlacements)
            || Array.isArray(payload?.variants);

        const result = await (isStructured
            ? ProductsService.updateStructured(mp, actor, payload)
            : ProductsService.updateSimple(mp, actor, payload as Partial<ProductFormDataDTO>));

        await ProductsService.invalidateProductCache(id);
        ProductsService.syncHealth(id, mp.shop_id ? String(mp.shop_id) : (result?.shopInfo?.id || ''));
        return result;
    }

    static async delete(id: string, actor: ProductActor): Promise<{ success: boolean; message: string }> {
        if (!mongoose.Types.ObjectId.isValid(id)) throw new Error('Không tìm thấy sản phẩm cần xóa.');
        const mp = await MongoProduct.findById(id);
        if (!mp) throw new Error('Không tìm thấy sản phẩm cần xóa.');
        await ProductsService.assertOwnership(mp, actor);

        mp.is_hidden = true;
        mp.status = 'UNPUBLISHED';
        mp.listing_status = 'INACTIVE';
        await mp.save();
        await MongoVariant.updateMany({ product_id: mp._id }, { $set: { is_active: false } });
        await Shop.updateOne({ _id: mp.shop_id }, { $inc: { listing_count: -1 } });

        await ProductsService.invalidateProductCache(id);
        logger.info(`Soft deleted product: ${id} by ${actor.id}`);
        return { success: true, message: 'Đã xóa sản phẩm thành công.' };
    }

    static async batchDelete(ids: string[], actor: ProductActor): Promise<{ success: boolean; count: number }> {
        const scoped = await ProductsService.scopeIdsToActor(ids, actor);
        if (scoped.length === 0) return { success: true, count: 0 };

        const result = await MongoProduct.updateMany(
            { _id: { $in: scoped } },
            { $set: { is_hidden: true, status: 'UNPUBLISHED', listing_status: 'INACTIVE' } }
        );
        await MongoVariant.updateMany({ product_id: { $in: scoped } }, { $set: { is_active: false } });

        await ProductsService.invalidateProductCache();
        logger.info(`Batch soft deleted ${result.modifiedCount} products by ${actor.id}`);
        return { success: true, count: result.modifiedCount };
    }

    static async updateStatus(ids: string[], status: ProductStatus, actor: ProductActor): Promise<{ success: boolean; count: number }> {
        const scoped = await ProductsService.scopeIdsToActor(ids, actor);
        if (scoped.length === 0) return { success: true, count: 0 };

        const mongoStatus = status === 'OUT_OF_STOCK' ? 'ACTIVE' : status;
        const result = await MongoProduct.updateMany(
            { _id: { $in: scoped } },
            { $set: { listing_status: mongoStatus } }
        );

        await ProductsService.invalidateProductCache();
        logger.info(`Batch updated listing_status to ${mongoStatus} for ${result.modifiedCount} products by ${actor.id}`);
        return { success: true, count: result.modifiedCount };
    }

    private static async scopeIdsToActor(ids: string[], actor: ProductActor): Promise<mongoose.Types.ObjectId[]> {
        if (!Array.isArray(ids) || ids.length === 0) return [];
        const validIds = ids
            .filter(id => mongoose.Types.ObjectId.isValid(id))
            .map(id => new mongoose.Types.ObjectId(id));
        if (validIds.length === 0) return [];

        if (normalizeRole(actor.role) === 'admin') return validIds;

        const shop = await Shop.findOne({ owner_id: new mongoose.Types.ObjectId(actor.id) }).lean();
        if (!shop) return [];

        const owned = await MongoProduct.find({ _id: { $in: validIds }, shop_id: shop._id }).select('_id').lean();
        if (owned.length !== validIds.length) {
            logger.warn(`Actor ${actor.id} yêu cầu thao tác trên ${validIds.length} sản phẩm nhưng chỉ sở hữu ${owned.length}`);
        }
        return owned.map(p => p._id);
    }

    static async unpublish(id: string, reason?: string) {
        const mp = await MongoProduct.findById(id);
        if (!mp) throw new Error('Product not found');
        mp.status = 'UNPUBLISHED';
        mp.listing_status = 'INACTIVE';
        mp.unpublish_reason = reason;
        await mp.save();
        await ProductsService.invalidateProductCache(id);
        return ProductsService.getById(id, { includeHidden: true });
    }

    private static async listingIssues(mp: any): Promise<string[]> {
        const variants = await MongoVariant.find({ product_id: mp._id });
        try {
            await ProductsService.validate({
                title: mp.title,
                description: mp.description,
                categoryId: mp.category_ids?.[0]?.toString(),
                tagIds: (mp.tag_ids || []).map((t: any) => t.toString()),
                images: mp.images,
                variants: variants.map(v => ({ price: parseFloat(v.retail_price.toString()), stock: v.stock_quantity, sku: v.sku })),
                product_type: mp.product_type,
            });
            return [];
        } catch (err: any) {
            return Array.isArray(err?.errors) ? err.errors : [err?.message || 'Tin đăng chưa đạt chuẩn'];
        }
    }

    static async republish(id: string): Promise<{ product: any; warnings: string[] }> {
        const mp = await MongoProduct.findById(id);
        if (!mp) throw new Error('Product not found');

        const warnings = await ProductsService.listingIssues(mp);

        mp.status = 'PUBLISHED';
        mp.listing_status = 'ACTIVE';
        mp.unpublish_reason = undefined;
        mp.is_hidden = false;
        await mp.save();
        await ProductsService.invalidateProductCache(id);

        return { product: await ProductsService.getById(id, { includeHidden: true }), warnings };
    }

    /**
     * Danh mục có nhiều sản phẩm đang bán nhất, kèm số sản phẩm thật và ảnh bìa lấy từ sản phẩm
     * được đánh giá nhiều nhất trong danh mục. Dùng cho trang chủ khách vãng lai.
     */
    static async getFeaturedCategories(limit = 6): Promise<Array<{ _id: string; name: string; slug: string; product_count: number; cover_image: string | null }>> {
        const n = Math.min(24, Math.max(1, Math.floor(Number(limit)) || 6));
        return cacheService.getOrSet(`vietcraft:categories:featured:${n}`, async () => {
            const grouped = await MongoProduct.aggregate([
                { $match: { status: 'PUBLISHED', is_hidden: { $ne: true }, listing_status: 'ACTIVE', moderation_status: 'APPROVED' } },
                { $project: {
                    category_ids: 1, rating_count: 1, created_at: 1,
                    cover: { $arrayElemAt: ['$images', 0] },
                    has_cover: { $gt: [{ $size: { $ifNull: ['$images', []] } }, 0] },
                } },
                // Sản phẩm có ảnh + nhiều đánh giá đứng đầu để $first chọn ra ảnh bìa đẹp nhất.
                { $sort: { has_cover: -1, rating_count: -1, created_at: -1 } },
                { $unwind: '$category_ids' },
                { $group: { _id: '$category_ids', product_count: { $sum: 1 }, cover: { $first: '$cover' } } },
                { $sort: { product_count: -1 } },
                { $limit: n * 3 },
            ], { allowDiskUse: true });
            if (grouped.length === 0) return [];
            const cats: any[] = await Category.find({
                _id: { $in: grouped.map(g => g._id) },
                is_active: true, status: { $ne: 'banned' }, review_status: { $ne: 'banned' },
            }).select('name slug').lean();
            const byId = new Map(cats.map(c => [String(c._id), c]));
            return grouped
                .filter(g => byId.has(String(g._id)))
                .slice(0, n)
                .map(g => {
                    const c = byId.get(String(g._id));
                    const cover = typeof g.cover === 'string' && g.cover.trim() !== '' ? g.cover : null;
                    return { _id: String(c._id), name: c.name, slug: c.slug, product_count: g.product_count, cover_image: cover };
                });
        }, 600);
    }

    /** Số liệu cho khối mở đầu trang chủ: tổng sản phẩm đang bán và số lên kệ trong 7 ngày qua. */
    static async getHomeStats(): Promise<{ totalProducts: number; newThisWeek: number }> {
        return cacheService.getOrSet('vietcraft:products:home-stats', async () => {
            const base = { ...PUBLIC_QUERY, listing_status: 'ACTIVE' };
            const since = new Date(Date.now() - 7 * 86_400_000);
            const [totalProducts, newThisWeek] = await Promise.all([
                MongoProduct.countDocuments(base),
                MongoProduct.countDocuments({ ...base, created_at: { $gte: since } }),
            ]);
            return { totalProducts, newThisWeek };
        }, 300);
    }

    static async listActiveCategories() {
        return categoryService.listActive();
    }

    /**
     * Thẻ đã duyệt; có `categoryId` thì kèm `related_count` = số sản phẩm cùng nhóm danh mục đang dùng thẻ,
     * để form chỉ gợi ý thẻ hợp ngành (điện thoại không bị gợi ý thẻ áo quần).
     * shortcut: nhóm = danh mục gốc + con trực tiếp (cây 2 cấp); cây sâu hơn thì gom theo cả nhánh.
     */
    static async listTags(categoryId?: string) {
        const tags: any[] = await tagsService.listApproved();
        if (!categoryId || !mongoose.Types.ObjectId.isValid(categoryId)) return tags;
        const cat: any = await Category.findById(categoryId).select('parent_id').lean();
        if (!cat) return tags;
        const rootId = cat.parent_id || cat._id;
        const family = await Category.find({ $or: [{ _id: rootId }, { parent_id: rootId }] }).select('_id').lean();
        const counts = await MongoProduct.aggregate([
            { $match: { category_ids: { $in: family.map((c: any) => c._id) } } },
            { $unwind: '$tag_ids' },
            { $group: { _id: '$tag_ids', n: { $sum: 1 } } },
        ]);
        const byId = new Map(counts.map(c => [String(c._id), c.n as number]));
        return tags.map(t => ({ ...t, related_count: byId.get(String(t._id)) ?? 0 }));
    }
}

export default ProductsService;
