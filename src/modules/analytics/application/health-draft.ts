import mongoose from 'mongoose';
import { Category } from '../../category/infrastructure/models/category.model';
import { Tag } from '../../tags/infrastructure/models/tag.model';
import { BlankClient } from '../../product/application/blank-client.service';
import { ProductsService, isAcceptableImageUrl } from '../../product/application/product.service';
import {
    colorsToVariants, coverFirst, isPodPayload, podToVariants, podVariantsFromPayload, simpleDescription, simpleImages, skuVariant, VariantInput,
} from '../../product/application/product-normalize';
import { CommissionSetting } from '../../../shared/services/commission-setting.service';
import { withCommission } from '../../../shared/utils/commission';
import { normalizeMaterials } from '../../../shared/utils/materials';
import { BodyResult } from './health-feedback';

const UPLOAD_PATH = /^\/([^/]+)\/image\/upload\/./;
const MAX_IMAGES = 8;
const MAX_VARIANTS = 200;

export function imageUrlAllowed(url: string): boolean {
    if (url.length > 2048) return false;
    let u: URL, plain: string;
    try { u = new URL(url); plain = decodeURIComponent(u.pathname); } catch { return false; }
    const cloud = process.env.CLOUDINARY_CLOUD_NAME;
    const m = UPLOAD_PATH.exec(u.pathname);
    return u.href === url && u.protocol === 'https:' && u.host === 'res.cloudinary.com' && !u.username && !u.password
        && !/%2e|%2f|%5c/i.test(u.pathname) && !/\.\.|\\|fetch:/i.test(plain)
        && m !== null && (!cloud || m[1] === cloud);
}

export function hostedImages(images: unknown[]): { urls: string[]; skipped: number } {
    const unique = [...new Set(images.filter((u): u is string => typeof u === 'string' && u.length > 0))];
    const ok = unique.filter(u => isAcceptableImageUrl(u) && imageUrlAllowed(u));
    return { urls: ok.slice(0, MAX_IMAGES), skipped: unique.length - ok.length };
}

const list = (v: unknown, max: number): any[] => (Array.isArray(v) ? v.slice(0, max) : []);
const validId = (v: unknown): v is string => typeof v === 'string' && mongoose.Types.ObjectId.isValid(v);

async function categoryOf(id: unknown): Promise<{ id: string; name: string } | null> {
    if (!validId(id)) return null;
    const c: any = await Category.findById(id).select('_id name is_active').lean();
    return c && c.is_active !== false ? { id: String(c._id), name: c.name } : null;
}

async function tagNames(p: any): Promise<string[]> {
    const ids = list(p.tagIds, 50).filter(validId);
    const docs = ids.length ? await Tag.find({ _id: { $in: ids } }).select('name').lean() : [];
    const fresh = list(p.newTagNames, 50).map((n: unknown) => String(n || ''));
    return [...docs.map(d => d.name), ...fresh].map(s => s.trim().slice(0, 40)).filter(Boolean).slice(0, 20);
}

async function simpleVariants(p: any, categoryId: string | null): Promise<VariantInput[] | null> {
    const pct = await CommissionSetting.resolvePercent(categoryId, 'READY_TO_SHIP');
    if (p.skus !== undefined) {
        try { return ProductsService.normalizeSkus(p.skus).map(s => skuVariant(s, pct)); } catch { return null; }
    }
    const base = Number(p.price) || 0;
    if (base <= 0) return null;
    const stock = Math.max(0, Number(p.stock) || 0);
    return colorsToVariants(list(p.colors, 50), 'DRAFT', stock, withCommission(base, pct), list(p.sizes, 50));
}

async function podDraft(p: any, sellerId: string, categoryId: string | null): Promise<{ variants: VariantInput[] | null; images: string[] }> {
    const blank = await BlankClient.getBlank(String(p.blankId), sellerId).catch(() => undefined);
    const picked = list(p.images, 50);
    const images = coverFirst(picked.length ? picked : (blank ? [blank.default_image] : []), p.thumbnail);
    if (!blank) return { variants: null, images };
    const pct = await CommissionSetting.resolvePercent(categoryId, 'POD_TEMPLATE');
    const pv = podVariantsFromPayload(list(p.variants, MAX_VARIANTS), blank, []);
    return { variants: podToVariants(blank, pv, pct), images };
}

const toAiVariant = (v: VariantInput) => ({
    retail_price: Math.max(0, Number(v.price) || 0),
    stock_quantity: Math.max(0, Math.floor(Number(v.stock ?? 100) || 0)),
    is_active: true,
    ...(v.color ? { color: String(v.color).slice(0, 80) } : {}),
    ...(v.size ? { size: String(v.size).slice(0, 30) } : {}),
});

export async function buildHealthDraft(raw: unknown, sellerId: string): Promise<BodyResult<Record<string, unknown>> & { skipped?: number }> {
    const p: any = raw && typeof raw === 'object' ? raw : {};
    const title = typeof p.title === 'string' ? p.title.trim() : '';
    if (title.length < 1 || title.length > 200) return { invalid: 'title' };

    const pod = isPodPayload(p);
    const [category, tags] = await Promise.all([categoryOf(p.categoryId), tagNames(p)]);
    const built = pod
        ? await podDraft(p, sellerId, category?.id ?? null)
        : { variants: await simpleVariants(p, category?.id ?? null), images: simpleImages(list(p.images, 50), p.thumbnail) };
    const description = pod ? (typeof p.description === 'string' ? p.description.trim() : '') : simpleDescription(p.description, title);
    const { urls, skipped } = hostedImages(built.images);

    return {
        skipped,
        body: {
            title,
            description: description.slice(0, 5000),
            tags,
            materials: normalizeMaterials(p.materials),
            category: (category?.name ?? '').slice(0, 80),
            image_urls: urls,
            ...(pod ? { product_type: 'POD_TEMPLATE' } : {}),
            ...(built.variants ? { variants: built.variants.slice(0, MAX_VARIANTS).map(toAiVariant) } : {}),
        },
    };
}
