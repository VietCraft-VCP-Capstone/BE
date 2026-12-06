// Ý tưởng AI cho dịp mùa vụ: kho tín hiệu, chọn tín hiệu cho từng đợt, dựng prompt và đọc kết quả LLM.
// Mỗi ý tưởng neo vào một tín hiệu dữ liệu riêng (nhóm bán chạy / từ khóa cơ hội) để các ý tưởng không cùng một khuôn
// và "Gợi ý thêm" luôn dựa vào tín hiệu chưa dùng.
import { isGrounded } from './llm-grounding';
import { lessonPromptBlock, type PreviousSeasonLesson } from './seasonal-lesson';
import { stableIdeaId } from './seasonal-plan';

export const IDEAS_PER_BATCH = 3;
export const MAX_IDEAS_PER_CAMPAIGN = 30;

export interface ShopSeasonalIdea {
    id: string;
    title: string;
    concept: string;
    target_price_vnd: number;
    tags: string[];
    why_it_fits_shop: string;
    source_type: 'llm_scoped' | 'draft_synthesized';
    draft_basis: {
        shop_style: string;
        price_band: string;
        trend_signal: string;
        top_keywords: string[];
    };
}

/** Dữ liệu dựng prompt ý tưởng (lưu kèm ý tưởng để "Gợi ý thêm" dùng lại). */
export interface IdeaInputs {
    shopName: string;
    catName: string;
    campId: string;
    campName: string;
    eventYear: number;
    shopStyleKeywords: string[];
    shopSampleTitles: string[];
    priceBand: { min: number; max: number; avg: number };
    topOppKeywords: Array<{ tag: string; volume: number; competition: number; wow?: number | null }>;
    ordersGrowth?: number | null;
    spendingGrowth?: number | null;
    comboInd?: number | null;
    occasionIndustryClusters?: Array<{ title?: string; price_vnd?: number; sold_count?: number; platform?: string }>;
    occasionIndustryPriceBand?: { min?: number; max?: number; avg?: number };
    industryScale?: { productsCount?: number; sellersCount?: number; totalSold?: number };
    /** Bài học mùa trước của shop cho dịp này (đánh giá + ghi chú + kết quả ý tưởng) */
    previousSeason?: PreviousSeasonLesson | null;
}

export interface IdeaAnchor { key: string; text: string }

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

const OCCASION_MARKERS: Record<string, string[]> = {
    tet_duong_lich: ['năm mới', 'tết dương'],
    tet: ['tết', 'lì xì', 'du xuân', 'chúc tết'],
    valentine: ['valentine', '14/2', 'tình nhân'],
    '8/3': ['8/3', 'quốc tế phụ nữ'],
    '30/4': ['30/4', '1/5', 'đi biển'],
    ngay_cua_me: ['ngày của mẹ'],
    '1/6': ['1/6', 'thiếu nhi'],
    ngay_cua_cha: ['ngày của cha'],
    khai_giang: ['khai giảng', 'tựu trường'],
    trung_thu: ['trung thu'],
    '20/10': ['20/10', 'phụ nữ việt nam'],
    halloween: ['halloween'],
    '20/11': ['20/11', 'thầy cô', 'nhà giáo'],
    noel: ['noel', 'giáng sinh', 'christmas'],
};

const NON_SEASONAL_MARKERS = ['quà cưới', 'đám cưới', 'tân gia', 'sinh nhật', 'khai trương', 'thôi nôi', 'đầy tháng'];

/** Cụm từ đặc trưng của CÁC DỊP KHÁC (không thuộc `campId`), dùng để lọc tín hiệu & tag lạc mùa. */
export function foreignOccasionTerms(campId: string): string[] {
    const cid = norm(campId);
    const own = new Set(OCCASION_MARKERS[cid] || []);
    const out = new Set<string>(NON_SEASONAL_MARKERS);
    for (const [k, ms] of Object.entries(OCCASION_MARKERS)) {
        if (k === cid) continue;
        for (const m of ms) {
            if (!own.has(m)) out.add(m);
        }
    }
    return [...out];
}

const hasForeignTerm = (text: string, foreign: string[]): boolean => {
    const low = norm(text);
    return foreign.some(f => low.includes(f));
};

/** Mọi nhóm bán chạy có tên, rồi mọi từ khóa cơ hội (bỏ tín hiệu lạc mùa); key ổn định theo tên. */
export function anchorPool(inputs: IdeaInputs): IdeaAnchor[] {
    const out: IdeaAnchor[] = [];
    const seen = new Set<string>();
    const foreign = foreignOccasionTerms(inputs.campId);
    const add = (key: string, text: string) => {
        if (seen.has(key)) return;
        seen.add(key);
        out.push({ key, text });
    };
    for (const c of inputs.occasionIndustryClusters || []) {
        const title = norm(c?.title);
        if (!title || hasForeignTerm(title, foreign)) continue;
        add(`cluster:${title}`, `nhóm bán chạy "${c.title}" (${c.sold_count ?? 0} bán, ${c.price_vnd?.toLocaleString('vi-VN') ?? ''}đ, ${c.platform})`);
    }
    for (const k of inputs.topOppKeywords || []) {
        const tag = norm(k?.tag);
        if (!tag || hasForeignTerm(tag, foreign)) continue;
        add(`kw:${tag}`, `từ khóa "${k.tag}" (nhu cầu: ${k.volume}, đối thủ: ${k.competition})`);
    }
    return out;
}

/** Tín hiệu đã dùng của mục ý tưởng đã lưu; mục kiểu cũ (chưa lưu) coi đợt đầu đã dùng 3 tín hiệu đầu. */
export function usedAnchorsOf(entry: { used_anchors?: unknown } | null | undefined, pool: IdeaAnchor[]): string[] {
    if (Array.isArray(entry?.used_anchors)) return entry!.used_anchors.map(String);
    return pool.slice(0, IDEAS_PER_BATCH).map(a => a.key);
}

export function nextAnchors(pool: IdeaAnchor[], used: string[], n = IDEAS_PER_BATCH): IdeaAnchor[] {
    const usedSet = new Set(used);
    return pool.filter(a => !usedSet.has(a.key)).slice(0, n);
}

const priceBandText = (inputs: IdeaInputs) =>
    `${Math.round(inputs.priceBand.min / 1000)}k – ${Math.round(inputs.priceBand.max / 1000)}k`;

export function draftBasisOf(inputs: IdeaInputs): ShopSeasonalIdea['draft_basis'] {
    return {
        shop_style: inputs.shopStyleKeywords.slice(0, 5).join(', ') || inputs.catName,
        price_band: priceBandText(inputs),
        trend_signal: inputs.ordersGrowth != null
            ? `Cầu dịp +${inputs.ordersGrowth}%, AOV ngành +${inputs.spendingGrowth ?? 0}%`
            : 'Dữ liệu đa sàn',
        top_keywords: inputs.topOppKeywords.slice(0, 4).map(k => k.tag),
    };
}

const ROLES = ['sản phẩm chủ lực đúng phong cách shop', 'set/combo quà tăng giá trị đơn', 'món dễ chốt ở đáy khung giá'];

/** Prompt soạn ý tưởng: số ý tưởng = số tín hiệu (đợt đầu không có tín hiệu thì 3); `existingTitles` để tránh trùng. */
export function ideasPrompt(inputs: IdeaInputs, anchors: IdeaAnchor[], existingTitles: string[]): string {
    const n = anchors.length || IDEAS_PER_BATCH;
    const p = inputs;
    const priceBandStr = priceBandText(p);
    const shopStyleStr = draftBasisOf(p).shop_style;
    const anchorLines = Array.from({ length: n }, (_, i) =>
        `  Ý tưởng ${i + 1}: ${anchors[i] ? `dựa vào ${anchors[i].text}` : 'không có tín hiệu riêng'} · vai trò: ${ROLES[i % ROLES.length]}`,
    ).join('\n');
    const existingBlock = existingTitles.length
        ? `\nĐÃ CÓ (không được trùng hay na ná, kể cả đổi vài chữ):\n${existingTitles.map(t => `  - ${t}`).join('\n')}\n`
        : '';
    return `Bạn là chuyên gia phát triển sản phẩm TMĐT. Hãy đọc BẢN PHÁC THẢO DỮ LIỆU THẬT dưới đây và tổng hợp đúng ${n} ý tưởng sản phẩm MỚI cho shop (phải bám sát SỐ LIỆU TOÀN NGÀNH CỦA DỊP ${p.campName} ${p.eventYear} đồng thời mang PHONG CÁCH RIÊNG của shop; KHÔNG tự bịa thêm số liệu ngoài bản phác thảo; TUYỆT ĐỐI KHÔNG nhắc tới các năm cũ như 2023, 2024, 2025 — nếu cần ghi năm chỉ được dùng năm ${p.eventYear}):

BẢN PHÁC THẢO (STRICT SCOPE):
- Shop: "${p.shopName}" · Ngành: "${p.catName}" · Năm sự kiện: ${p.eventYear}
- Sản phẩm mẫu & phong cách shop: ${p.shopSampleTitles.slice(0, 4).join(' | ') || 'Chưa có'} (từ khóa phong cách: ${shopStyleStr})
- Khung giá shop: ${priceBandStr} (trung bình ${p.priceBand.avg.toLocaleString('vi-VN')}đ)
- Dịp mua sắm: ${p.campName} ${p.eventYear}
- Số liệu TOÀN NGÀNH trong dịp ${p.campName}:
  + Quy mô ngành: ${p.industryScale?.productsCount ?? 'N/A'} sản phẩm từ ${p.industryScale?.sellersCount ?? 'N/A'} gian hàng (${p.industryScale?.totalSold ?? 'N/A'} lượt bán đa sàn)
  + Dải giá ngành dịp này: ${p.occasionIndustryPriceBand?.min ? `${Math.round(p.occasionIndustryPriceBand.min / 1000)}k–${Math.round((p.occasionIndustryPriceBand.max || 0) / 1000)}k` : priceBandStr}
  + Nhóm sản phẩm đang bán chạy toàn ngành dịp ${p.campName}: ${(p.occasionIndustryClusters || []).slice(0, 3).map(c => `"${c.title}" (${c.sold_count ?? 0} bán, ${c.price_vnd?.toLocaleString('vi-VN') ?? ''}đ, ${c.platform})`).join('; ') || 'Đang tổng hợp'}
- Tín hiệu thuật toán (QuantileForecaster + STL 5 năm): Cầu cao điểm +${p.ordersGrowth ?? 'N/A'}%, Giá trị đơn ngành +${p.spendingGrowth ?? 'N/A'}%, Tỷ lệ combo ngành ${p.comboInd ?? 'N/A'}%
- Từ khóa cơ hội toàn ngành: ${p.topOppKeywords.slice(0, 5).map(k => `"${k.tag}" (nhu cầu: ${k.volume}, đối thủ: ${k.competition})`).join('; ')}
${lessonPromptBlock(p.previousSeason)}
${existingBlock}
PHÂN VAI (bắt buộc, theo đúng thứ tự):
${anchorLines}

QUY TẮC BẮT BUỘC VỀ TÍNH MÙA VỤ & SỰ KHÁC BIỆT:
- BÁM CHẶT DỊP ${p.campName}: Mọi "title" PHẢI thể hiện rõ dấu ấn/chủ đề/bối cảnh sử dụng của dịp ${p.campName} (tên gọi dịp, không khí, màu sắc, họa tiết, công năng hoặc set quà đúng mùa — KHÔNG lấy nguyên tên sản phẩm ngày thường rồi bỏ trống liên kết với dịp ${p.campName}).
- TUYỆT ĐỐI KHÔNG đưa tên hay thẻ tag của dịp khác hoặc sự kiện cá nhân không liên quan (như quà cưới, sinh nhật, tân gia, Noel/Valentine/20-11 nếu không phải dịp ${p.campName}).
- Mỗi ý tưởng là một LOẠI SẢN PHẨM khác nhau (vd không được tất cả đều là "set áo + váy/quần") và khác cách bán (đơn lẻ / combo / món nhỏ).
- Tên và mô tả không dùng chung khuôn câu, chung cụm mở đầu hay chung chi tiết trang trí (ren, hoa, bèo... chỉ xuất hiện ở tối đa 1 ý tưởng).
- "concept" nói điểm khác biệt cụ thể (chất liệu, chi tiết thiết kế, cách đóng gói, ai mua tặng ai); KHÔNG kết câu bằng "trong dịp ${p.campName} ${p.eventYear}".
- "why_it_fits_shop" trích đúng tín hiệu đã phân cho ý tưởng đó (tên nhóm/từ khóa và số của nó), không dùng chung một câu cho các ý tưởng.

Yêu cầu trả về JSON array đúng ${n} phần tử:
[
  {
    "title": "Tên ý tưởng sản phẩm gắn rõ với dịp ${p.campName} và phong cách shop (8-14 từ, không ghi năm cũ, không dùng tên dịp khác)",
    "concept": "Điểm khác biệt cụ thể về thiết kế / chất liệu / đóng gói / người mua phù hợp mùa ${p.campName} (1-2 câu)",
    "target_price_vnd": số nguyên VND phù hợp khung giá shop & ngành (${Math.min(p.priceBand.min, p.occasionIndustryPriceBand?.min || p.priceBand.min)}-${Math.max(Math.round(p.priceBand.max * 1.25), p.occasionIndustryPriceBand?.max || p.priceBand.max)}),
    "tags": ["tag gắn dịp ${p.campName}", "tag loại sản phẩm", "tag phong cách"],
    "why_it_fits_shop": "Trích tín hiệu đã phân cho ý tưởng này (tên + số) và vì sao hợp phong cách shop (1 câu)"
  }
]`;
}

const clean = (v: unknown) => String(v ?? '').replace(/[*_#]/g, '').trim();

/** Ý tưởng hợp lệ từ JSON của LLM: đủ tên + mô tả, số trong câu chữ có trong dữ liệu, không trùng tên đã có, không lẫn từ khóa dịp khác. */
export function parseLlmIdeas(parsed: unknown, inputs: IdeaInputs, existingTitles: string[]): ShopSeasonalIdea[] {
    if (!Array.isArray(parsed)) return [];
    const draftBasis = draftBasisOf(inputs);
    const foreign = foreignOccasionTerms(inputs.campId);
    const seen = new Set(existingTitles.map(norm));
    const out: ShopSeasonalIdea[] = [];
    for (const item of parsed.slice(0, IDEAS_PER_BATCH) as any[]) {
        const title = clean(item?.title).replace(/\s+/g, ' ');
        const concept = clean(item?.concept);
        if (!title || !concept || seen.has(norm(title))) continue;
        if (hasForeignTerm(title, foreign)) continue;
        const price = Math.max(50000, Math.round((Number(item.target_price_vnd) || inputs.priceBand.avg) / 1000) * 1000);
        const why = clean(item.why_it_fits_shop);
        // LLM chỉ diễn giải: số trong câu chữ phải có trong dữ liệu đầu vào (hoặc là giá chính nó đề xuất)
        if (!isGrounded([title, concept, why], { inputs, draftBasis, price, raw: item.target_price_vnd })) continue;
        seen.add(norm(title));
        const rawTags: string[] = Array.isArray(item.tags)
            ? item.tags.map((t: any) => String(t).trim()).filter(Boolean)
            : draftBasis.top_keywords.slice(0, 3);
        const cleanTags = rawTags.filter(t => !hasForeignTerm(t, foreign)).slice(0, 5);
        out.push({
            id: stableIdeaId('ai', inputs.campId, title),
            title,
            concept,
            target_price_vnd: price,
            tags: cleanTags.length > 0 ? cleanTags : [inputs.campName],
            why_it_fits_shop: why,
            source_type: 'llm_scoped',
            draft_basis: draftBasis,
        });
    }
    return out;
}

/** Chỉ giữ các trường dựng prompt (bỏ ID shop, ý tưởng đã lưu…) để lưu kèm ý tưởng. */
export function pickIdeaInputs(src: IdeaInputs): IdeaInputs {
    return {
        shopName: src.shopName,
        catName: src.catName,
        campId: src.campId,
        campName: src.campName,
        eventYear: src.eventYear,
        shopStyleKeywords: src.shopStyleKeywords || [],
        shopSampleTitles: src.shopSampleTitles || [],
        priceBand: src.priceBand,
        topOppKeywords: src.topOppKeywords || [],
        ordersGrowth: src.ordersGrowth ?? null,
        spendingGrowth: src.spendingGrowth ?? null,
        comboInd: src.comboInd ?? null,
        occasionIndustryClusters: src.occasionIndustryClusters || [],
        occasionIndustryPriceBand: src.occasionIndustryPriceBand,
        industryScale: src.industryScale,
        previousSeason: src.previousSeason ?? null,
    };
}
