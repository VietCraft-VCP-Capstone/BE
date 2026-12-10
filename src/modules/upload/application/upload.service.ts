import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { sanitizeImage } from '../../../shared/upload/image-sanitize';
import { isCloudinaryEnabled, uploadImage, deleteImage, CloudinaryAsset } from '../../../infrastructure/storage/cloudinary.service';
import { UPLOAD_ROOT, publicUrl } from '../../../shared/upload/upload.middleware';
import { logger } from '../../../shared/utils/logger';

export interface UploadResult {
    url: string;
    publicId?: string;
    width?: number;
    height?: number;
    format?: string;
    bytes?: number;
    storage: 'cloudinary' | 'local';
}

export class UploadService {
    /**
     * Tải lên 1 ảnh đơn lẻ (từ RAM Buffer của Multer).
     * Hỗ trợ tự động chuyển đổi sang Cloudinary, có fallback lưu local nếu Cloudinary tắt hoặc gặp lỗi.
     */
    static async uploadSingle(
        file: Express.Multer.File,
        options: { folder?: string; isAvatar?: boolean } = {}
    ): Promise<UploadResult> {
        if (!file || !file.buffer) {
            throw new Error('Không nhận được dữ liệu tệp tin.');
        }

        // 1. Kiểm tra kích thước (chống ảnh bom), giải mã có giới hạn, bỏ EXIF/GPS và mã hoá lại.
        //    Avatar được cắt vuông 400x400 ngay tại đây.
        const clean = await sanitizeImage(file.buffer, options.isAvatar ? { resize: { width: 400, height: 400 } } : {});
        const folder = options.folder || 'general';

        // 2. Thử upload lên Cloudinary trước (luôn gửi bản đã làm sạch)
        if (isCloudinaryEnabled()) {
            try {
                const transformations: any[] = [];
                if (options.isAvatar) {
                    transformations.push({
                        width: 400,
                        height: 400,
                        crop: 'fill',
                        gravity: 'face',
                    });
                }

                const asset: CloudinaryAsset = await uploadImage(clean.buffer, {
                    folder: `vietcraft/${folder}`,
                    filename: `upload${clean.ext}`,
                    mimetype: clean.mimetype,
                    transformation: transformations,
                });

                return {
                    url: asset.url,
                    publicId: asset.publicId,
                    width: asset.width || clean.width,
                    height: asset.height || clean.height,
                    format: asset.format || clean.format,
                    bytes: asset.bytes || clean.buffer.length,
                    storage: 'cloudinary',
                };
            } catch (err: any) {
                logger.warn(`Cloudinary upload failed (${err.message}). Tự động fallback lưu vào ổ đĩa local.`);
            }
        }

        // 3. Fallback: Lưu vào đĩa cục bộ (uploads/<folder>/<uuid>.<ext>), đuôi theo định dạng thật
        const filename = `${crypto.randomUUID()}${clean.ext}`;
        const targetDir = path.join(UPLOAD_ROOT, folder);
        await fs.promises.mkdir(targetDir, { recursive: true });

        const absPath = path.join(targetDir, filename);
        await fs.promises.writeFile(absPath, clean.buffer);

        return {
            url: publicUrl(absPath),
            width: clean.width,
            height: clean.height,
            format: clean.format,
            bytes: clean.buffer.length,
            storage: 'local',
        };
    }

    /**
     * Xóa ảnh: Xóa trên Cloudinary nếu có publicId, hoặc xóa file local nếu là đường dẫn /uploads/.
     */
    static async deleteResource(identifier: string): Promise<{ success: boolean; message: string }> {
        if (!identifier) {
            return { success: false, message: 'Thiếu định danh ảnh cần xóa.' };
        }

        // Nếu là publicId của Cloudinary
        if (identifier.includes('vietcraft/') || !identifier.startsWith('/uploads/')) {
            const clRes = await deleteImage(identifier);
            if (clRes.success) {
                return { success: true, message: 'Đã xóa ảnh trên Cloudinary thành công.' };
            }
        }

        // Nếu là URL local /uploads/...
        if (identifier.startsWith('/uploads/')) {
            const rel = identifier.replace(/^\/uploads\//, '');
            const abs = path.resolve(UPLOAD_ROOT, rel);
            if (abs.startsWith(UPLOAD_ROOT)) {
                try {
                    await fs.promises.unlink(abs);
                    return { success: true, message: 'Đã xóa file cục bộ thành công.' };
                } catch {
                    // file có thể đã không tồn tại
                }
            }
        }

        return { success: true, message: 'Hoàn tất xử lý yêu cầu xóa.' };
    }
}

export default UploadService;
