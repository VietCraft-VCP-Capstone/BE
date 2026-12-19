import { getKycStore } from '../../../shared/kyc-store/kyc-store';
import { isKycFilename, saveEncryptedKycFile } from '../../../shared/upload/kyc-storage.middleware';
import { generatePresignedToken } from '../../../shared/utils/crypto.service';
import { logger } from '../../../shared/utils/logger';
import { KycOcrScan } from '../infrastructure/models/kyc-ocr-scan.model';
import { SellerApplication } from '../infrastructure/models/seller-application.model';
import { CccdSide, InvalidImageError, requestCccdOcr, saveOcrScan } from './cccd-ocr.client';

const OCR_TIMEOUT_MS = 8_000;
const SIDE_TEXT = { front: 'mặt trước', back: 'mặt sau' };

interface UploadOptions {
    side: CccdSide;
    force: boolean;
    replaces?: string;
}

export async function discardKycFile(userId: string, name?: string): Promise<void> {
    if (!isKycFilename(name) || !name.startsWith(`kyc_${userId}_`)) return;
    try {
        const inUse = await SellerApplication.exists({
            user_id: userId,
            $or: ['front_id_image', 'back_id_image', 'portrait_image', 'business_license_image']
                .map(field => ({ [`kyc_data.${field}`]: name })),
        });
        if (inUse) return;
        await getKycStore().remove(name);
        await KycOcrScan.deleteMany({ user_id: userId, filename: name });
    } catch (err: any) {
        logger.warn(`[Seller KYC] Chưa xóa được ảnh cũ ${name}: ${err.message}`);
    }
}

export async function uploadCccd(userId: string, file: { mimetype: string; buffer: Buffer }, options: UploadOptions) {
    const { side, force, replaces } = options;
    let scan: any = null;
    try {
        scan = await requestCccdOcr(file.buffer, file.mimetype, side, OCR_TIMEOUT_MS);
    } catch (err: any) {
        if (err instanceof InvalidImageError) return { accepted: false, can_force: false, message: err.message };
        logger.warn('[Seller KYC] OCR không sẵn sàng, lưu ảnh không kèm kết quả quét.');
    }
    if (scan && !scan.success) {
        return { accepted: false, can_force: false, message: scan.error || 'Không đọc được ảnh. Vui lòng chọn ảnh khác.' };
    }
    if (scan && !scan.verification?.checks?.layout_detected && !force) {
        return {
            accepted: false,
            can_force: true,
            message: `Ảnh không giống ${SIDE_TEXT[side]} CCCD. Hãy chọn đúng mặt thẻ, chụp gần, rõ chữ và không lóa.`,
        };
    }

    const filename = await saveEncryptedKycFile(userId, file);
    await Promise.all([scan && saveOcrScan(userId, filename, side, scan), discardKycFile(userId, replaces)]);
    return {
        accepted: true,
        scanned: Boolean(scan),
        filename,
        secureUrl: `/api/seller/kyc/files/${filename}?token=${generatePresignedToken(filename).token}`,
        ocr_data: scan?.ocr_data ?? null,
        verification: scan?.verification ?? null,
    };
}
