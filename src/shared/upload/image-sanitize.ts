import sharp, { Metadata, OutputInfo } from 'sharp';

/**
 * Giới hạn số pixel ảnh đầu vào. Ảnh "bom" (file nhỏ nhưng kích thước cực lớn, ví dụ 15000x15000)
 * giải mã ra hàng GB RAM; mặc định của sharp (268 triệu pixel) quá cao cho container 768MB-1GB.
 * 40 triệu pixel (~8000x5000) đủ cho ảnh in khổ lớn.
 */
export const MAX_INPUT_PIXELS = Number(process.env.UPLOAD_MAX_PIXELS) || 40_000_000;
export const MAX_DIMENSION = 12_000;

// Không giữ cache ảnh đã giải mã giữa các request: giảm RAM đỉnh khi nhiều upload cùng lúc.
sharp.cache(false);

export class ImageRejectedError extends Error {
    statusCode = 400;
    constructor(message: string) {
        super(message);
        this.name = 'ImageRejectedError';
    }
}

export interface SanitizedImage {
    buffer: Buffer;
    width: number;
    height: number;
    format: 'jpeg' | 'png' | 'webp' | 'gif';
    ext: '.jpg' | '.png' | '.webp' | '.gif';
    mimetype: string;
}

/**
 * Kiểm tra kích thước TRƯỚC khi giải mã (chỉ đọc header), rồi giải mã có giới hạn và mã hoá lại:
 *  - xoay theo EXIF Orientation rồi bỏ toàn bộ metadata (EXIF GPS, thông tin máy chụp, ...)
 *  - giữ ICC profile để màu in không đổi
 *  - SVG/định dạng khác được chuyển thành PNG (không lưu SVG: chạy được script khi mở trực tiếp)
 */
export async function sanitizeImage(input: Buffer, opts: { resize?: { width: number; height: number } } = {}): Promise<SanitizedImage> {
    let meta: Metadata;
    try {
        meta = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
    } catch {
        throw new ImageRejectedError('Tệp tải lên không phải là định dạng ảnh hợp lệ (PNG, JPG, WebP).');
    }
    const width = meta.width || 0;
    const height = meta.pageHeight || meta.height || 0;
    if (!width || !height) {
        throw new ImageRejectedError('Ảnh không có kích thước hợp lệ.');
    }
    if (width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_INPUT_PIXELS) {
        throw new ImageRejectedError(`Ảnh quá lớn (${width}x${height}). Tối đa ${MAX_DIMENSION}px mỗi chiều và ${Math.round(MAX_INPUT_PIXELS / 1e6)} triệu điểm ảnh.`);
    }

    const animated = meta.format === 'gif' && (meta.pages || 1) > 1;
    let pipeline = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, animated, failOn: 'error' }).rotate();
    if (opts.resize) {
        pipeline = pipeline.resize(opts.resize.width, opts.resize.height, { fit: 'cover', position: 'center' });
    }
    if (meta.icc) pipeline = pipeline.keepIccProfile();

    let format: SanitizedImage['format'];
    switch (meta.format) {
        case 'jpeg': format = 'jpeg'; pipeline = pipeline.jpeg({ quality: 92, mozjpeg: true }); break;
        case 'webp': format = 'webp'; pipeline = pipeline.webp({ quality: 92 }); break;
        case 'gif': format = 'gif'; pipeline = pipeline.gif(); break;
        default: format = 'png'; pipeline = pipeline.png(); break;
    }

    let out: { data: Buffer; info: OutputInfo };
    try {
        out = await pipeline.toBuffer({ resolveWithObject: true });
    } catch {
        throw new ImageRejectedError('Không xử lý được ảnh (tệp hỏng hoặc không được hỗ trợ).');
    }
    const ext = ({ jpeg: '.jpg', png: '.png', webp: '.webp', gif: '.gif' } as const)[format];
    return {
        buffer: out.data,
        width: out.info.width,
        height: out.info.pageHeight || out.info.height,
        format,
        ext,
        mimetype: `image/${format}`,
    };
}
