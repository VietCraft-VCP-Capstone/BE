import { withCommission } from '../../../shared/utils/commission';
import type { Blank } from './blank-client.service';
import type { ProductColorVariantDTO, ProductSkuInputDTO } from './product.dto';

export interface VariantInput {
    color?: string;
    size?: string;
    material?: string;
    sku?: string;
    price?: number;
    base_cost?: number;
    stock?: number;
    mockup_image?: string;
}

export interface PodVariant {
    sku: string;
    color?: string;
    size?: string;
    material?: string;
    base_cost?: number;
    markup: number;
    stock: number;
}

export const isStructuredPayload = (payload: any): boolean =>
    payload?.blankId !== undefined || Array.isArray(payload?.designPlacements) || Array.isArray(payload?.variants);

export const isPodPayload = (payload: any): boolean =>
    payload?.blankId !== undefined && payload?.blankId !== null && payload?.blankId !== '';

export const simpleDescription = (description: unknown, title: string): string =>
    (typeof description === 'string' && description) || title;

export function coverFirst(images: string[], cover?: string): string[] {
    return cover && images.includes(cover) ? [cover, ...images.filter(img => img !== cover)] : images;
}

export function simpleImages(images: string[] | undefined, thumbnail?: string): string[] {
    const raw = images && images.length > 0 ? [...images] : (thumbnail ? [thumbnail] : []);
    return coverFirst(raw, thumbnail || raw[0]);
}

export function skuVariant(s: ProductSkuInputDTO, commissionPercent: number) {
    return { color: s.option, size: s.size, price: withCommission(s.price, commissionPercent), stock: s.stock };
}

export function podVariantsFromPayload(rawVars: any[], blank: Blank | undefined, errors: string[]): PodVariant[] {
    const out: PodVariant[] = [];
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
        out.push({
            sku,
            color: v.color || vari?.color || 'Màu mặc định',
            size: v.size || vari?.size || 'Freesize',
            material: v.material || vari?.material || (blank as any)?.material || 'Cotton',
            base_cost: Number(v.base_cost ?? vari?.base_cost ?? 50000),
            markup,
            stock,
        });
    });
    return out;
}

export function podToVariants(blank: Blank, podVariants: PodVariant[], commissionPercent: number, colorImages: Record<string, string> = {}): VariantInput[] {
    return podVariants.map(pv => {
        const vari = blank.variations?.find(v => v.sku === pv.sku);
        const baseCost = pv.base_cost ?? vari?.base_cost ?? 50000;
        const color = pv.color || vari?.color || 'Màu mặc định';
        const image = colorImages[(pv.color || vari?.color || '').trim()];
        return {
            sku: pv.sku,
            color,
            ...(image ? { mockup_image: image } : {}),
            size: pv.size || vari?.size || 'Freesize',
            material: pv.material || vari?.material || (blank as any)?.material || 'Cotton',
            base_cost: baseCost,
            price: withCommission(baseCost + pv.markup, commissionPercent),
            stock: pv.stock,
        };
    });
}

export function colorsToVariants(
    colors: ProductColorVariantDTO[] | undefined,
    baseSku: string,
    totalStock: number,
    listPrice: number,
    sizes?: string[]
): VariantInput[] {
    const validSizes = (sizes || []).map(s => String(s || '').trim()).filter(Boolean);
    const validColors = (colors || []).filter(c => c && c.name && c.name.trim());

    if (validColors.length > 0 && validSizes.length > 0) {
        const totalCombos = validColors.length * validSizes.length;
        const perVariant = Math.max(0, Math.floor(totalStock / totalCombos));
        const list: VariantInput[] = [];
        let count = 0;
        for (let cIdx = 0; cIdx < validColors.length; cIdx++) {
            const c = validColors[cIdx];
            for (const s of validSizes) {
                count++;
                list.push({
                    sku: `${baseSku}-${cIdx + 1}-${s}`,
                    color: c.name,
                    size: s,
                    mockup_image: c.hex,
                    price: listPrice,
                    stock: count === totalCombos ? totalStock - perVariant * (totalCombos - 1) : perVariant,
                });
            }
        }
        return list;
    }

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

    return [{ sku: baseSku, color: 'Tự nhiên', price: listPrice, stock: totalStock }];
}
