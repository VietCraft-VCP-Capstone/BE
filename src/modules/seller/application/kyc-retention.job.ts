import { config } from '../../../app/config';
import { getKycStore } from '../../../shared/kyc-store/kyc-store';
import { isKycFilename } from '../../../shared/upload/kyc-storage.middleware';
import { logger } from '../../../shared/utils/logger';
import { SellerApplication } from '../infrastructure/models/seller-application.model';

const DAY_MS = 24 * 60 * 60 * 1000;
const IMAGE_FIELDS = ['front_id_image', 'back_id_image', 'portrait_image'] as const;

export async function purgeExpiredKycImages(approvedDays: number, rejectedDays: number, now = Date.now()) {
    const hasImage = { $or: IMAGE_FIELDS.map(f => ({ [`kyc_data.${f}`]: { $exists: true, $ne: null } })) };
    const rules = [
        { status: 'APPROVED', days: approvedDays },
        { status: 'REJECTED', days: rejectedDays },
    ];
    const $unset = Object.fromEntries(IMAGE_FIELDS.map(f => [`kyc_data.${f}`, 1]));
    let purged = 0;

    for (const { status, days } of rules) {
        const expired = { status, 'review.reviewed_at': { $lt: new Date(now - days * DAY_MS) }, ...hasImage };
        const apps = await SellerApplication.find(expired).select('_id').lean();
        for (const { _id } of apps) {
            const before = await SellerApplication.findOneAndUpdate({ _id, ...expired }, {
                $unset,
                $push: { audit_trail: { action: 'ID_IMAGES_PURGED', timestamp: new Date(now), note: `Tự xóa ảnh CCCD sau ${days} ngày` } },
            }).lean();
            if (!before) continue;
            for (const field of IMAGE_FIELDS) {
                const name = before.kyc_data?.[field];
                if (!isKycFilename(name)) continue;
                await getKycStore().remove(name).catch((err: any) =>
                    logger.error(`[KYC Retention] Chưa xóa được ${name}: ${err.message}`));
            }
            purged++;
        }
    }
    return purged;
}

export class KycRetentionJob {
    private static timer: NodeJS.Timeout | null = null;

    static start(intervalMs = 6 * 60 * 60 * 1000) {
        if (this.timer || !config.kycRetention.enabled) return;
        const run = async () => {
            try {
                const { approvedDays, rejectedDays } = config.kycRetention;
                const purged = await purgeExpiredKycImages(approvedDays, rejectedDays);
                if (purged) logger.info(`[KYC Retention] Đã xóa ảnh CCCD của ${purged} hồ sơ.`);
            } catch (err: any) {
                logger.error(`[KYC Retention] ${err.message}`);
            }
        };
        void run();
        this.timer = setInterval(() => void run(), intervalMs);
    }
}
