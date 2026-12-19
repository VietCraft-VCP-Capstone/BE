import path from 'path';
import { config } from '../../../app/config';
import { encryptField } from '../../../shared/utils/crypto.service';
import { logger } from '../../../shared/utils/logger';
import { KycOcrScan } from '../infrastructure/models/kyc-ocr-scan.model';
import { summarizeOcrResult } from './kyc-ocr-check';

export type CccdSide = 'front' | 'back';

export class InvalidImageError extends Error {}

const UNAVAILABLE = 'Dịch vụ quét CCCD đang gặp sự cố. Bạn vui lòng tự nhập thông tin hoặc thử lại sau.';

export function kycMimeType(filename: string): string {
    const ext = path.extname(filename).toLowerCase();
    if (ext === '.png') return 'image/png';
    if (ext === '.webp') return 'image/webp';
    return 'image/jpeg';
}

export async function requestCccdOcr(image: Buffer, mimeType: string, side: CccdSide, timeoutMs = 30_000): Promise<any> {
    const form = new FormData();
    form.append('file', new Blob([image], { type: mimeType }), 'cccd');
    form.append('side', side);

    let response: Response;
    try {
        response = await fetch(`${config.aiAnalyticsUrl}/api/v1/ocr/cccd/`, {
            method: 'POST',
            headers: config.aiGatewaySecret ? { 'X-Gateway-Secret': config.aiGatewaySecret } : {},
            body: form,
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (err: any) {
        logger.error(`[Seller KYC] Không gọi được AI OCR: ${err?.name || 'Error'}`);
        throw new Error(UNAVAILABLE);
    }
    const body: any = await response.json().catch(() => null);
    if (response.status === 400) throw new InvalidImageError(body?.detail?.message || 'Ảnh không hợp lệ.');
    if (!response.ok || !body) {
        logger.error(`[Seller KYC] AI OCR Service Error (${response.status})`);
        throw new Error(UNAVAILABLE);
    }
    return body;
}

export async function saveOcrScan(userId: string, filename: string, side: CccdSide, data: any): Promise<void> {
    try {
        await KycOcrScan.findOneAndUpdate(
            { user_id: userId, filename, side },
            {
                data_encrypted: encryptField(JSON.stringify(summarizeOcrResult(side, data))),
                is_valid: Boolean(data.verification?.is_valid_format_and_quality),
                confidence_score: Number(data.verification?.confidence_score) || 0,
            },
            { upsert: true, setDefaultsOnInsert: true },
        );
    } catch (err: any) {
        logger.warn(`[Seller KYC] Không lưu được kết quả quét OCR: ${err?.name || 'Error'}`);
    }
}
