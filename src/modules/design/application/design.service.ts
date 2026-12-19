import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { Design } from '../infrastructure/models/design.model';
import { publicUrl, resolveUploadPath, DESIGN_DIR } from '../../../shared/upload/upload.middleware';
import { isCloudinaryEnabled, uploadImage, deleteImage } from '../../../infrastructure/storage/cloudinary.service';
import { logger } from '../../../shared/utils/logger';
import { sanitizeImage, ImageRejectedError } from '../../../shared/upload/image-sanitize';

export class ForbiddenError extends Error { }

function sanitizeName(value?: string): string {
    return (value || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
}

export class DesignService {

    static async uploadDesign(sellerId: string, file: Express.Multer.File, name?: string) {
        const source: Buffer | string = (file as any).buffer ?? file.path;
        const cleanupLocal = async () => {
            if (file.path) await fs.promises.unlink(file.path).catch(() => { });
        };

        // Chống ảnh bom + bỏ EXIF/GPS: mã hoá lại ảnh trước khi lưu ở bất kỳ đâu.
        let clean;
        try {
            const input = Buffer.isBuffer(source) ? source : await fs.promises.readFile(source);
            clean = await sanitizeImage(input);
        } catch (err) {
            await cleanupLocal();
            throw err instanceof ImageRejectedError ? err : new Error('File không phải ảnh hợp lệ.');
        }
        const meta = { width: clean.width, height: clean.height };

        let fileUrl: string;
        let storage: 'local' | 'cloudinary' = 'local';
        let publicId: string | undefined;

        if (isCloudinaryEnabled()) {
            try {
                const asset = await uploadImage(clean.buffer, { folder: 'designs', filename: `design${clean.ext}`, mimetype: clean.mimetype });
                await cleanupLocal();
                fileUrl = asset.url;
                storage = 'cloudinary';
                publicId = asset.publicId;
            } catch (err: any) {
                logger.warn(`Cloudinary upload failed (${err.message}), falling back to local file storage.`);
                const destPath = path.join(DESIGN_DIR, `${crypto.randomUUID()}${clean.ext}`);
                await fs.promises.writeFile(destPath, clean.buffer);
                await cleanupLocal();
                fileUrl = publicUrl(destPath);
                storage = 'local';
            }
        } else {
            // Ghi bản đã làm sạch thay cho file gốc multer đã lưu.
            const destPath = path.join(DESIGN_DIR, `${crypto.randomUUID()}${clean.ext}`);
            await fs.promises.writeFile(destPath, clean.buffer);
            await cleanupLocal();
            fileUrl = publicUrl(destPath);
        }

        const design = await Design.create({
            seller_id: sellerId,
            name: sanitizeName(name) || sanitizeName(file.originalname) || 'design',
            file_url: fileUrl,
            storage,
            public_id: publicId,
            width_px: meta.width,
            height_px: meta.height,
        });
        return design;
    }

    static async listMyDesigns(sellerId: string) {
        return Design.find({ seller_id: sellerId }).sort({ created_at: -1 }).lean();
    }

    static async deleteDesign(id: string, sellerId: string, role?: string) {
        if (!mongoose.Types.ObjectId.isValid(id)) throw new Error('Design not found');
        const design = await Design.findById(id);
        if (!design) throw new Error('Design not found');
        const isAdmin = String(role || '').toLowerCase() === 'admin';
        if (!isAdmin && design.seller_id.toString() !== sellerId) {
            throw new ForbiddenError('Không thể xóa thiết kế của người khác');
        }
        if (design.storage === 'cloudinary' && design.public_id) {
            deleteImage(design.public_id).catch(() => { });
        }
        const abs = resolveUploadPath(design.file_url);
        if (abs) fs.promises.unlink(abs).catch(() => { });
        await Design.findByIdAndDelete(id);
        return { deleted: true };
    }
}
export default DesignService;
