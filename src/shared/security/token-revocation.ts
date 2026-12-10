import crypto from 'crypto';
import { redisClient, isRedisReady } from '../../app/config';
import { logger } from '../utils/logger';

/**
 * Danh sách token đã đăng xuất (theo jti), giữ đến khi token hết hạn.
 * Lưu ở Redis để mọi instance cùng thấy; luôn ghi thêm vào bộ nhớ tiến trình làm dự phòng khi Redis lỗi.
 */
const KEY = (jti: string) => `auth:revoked:${jti}`;
const local = new Map<string, number>(); // jti -> exp (giây)

/** Định danh phiên: jti nếu token có (token mới), ngược lại hash của chính token (token cấp trước khi có jti). */
export function sessionIdOf(token: string, decoded: { jti?: string }): string {
    return decoded?.jti || `h:${crypto.createHash('sha256').update(token).digest('hex').slice(0, 32)}`;
}

function sweepLocal() {
    const now = Date.now() / 1000;
    for (const [jti, exp] of local) if (exp <= now) local.delete(jti);
}

export async function revokeToken(jti: string, exp: number): Promise<void> {
    const ttl = Math.ceil(exp - Date.now() / 1000);
    if (ttl <= 0) return;
    if (local.size > 10_000) sweepLocal();
    local.set(jti, exp);
    if (isRedisReady()) {
        try {
            await redisClient.set(KEY(jti), '1', { EX: ttl });
        } catch (err: any) {
            logger.warn(`[AUTH] Không ghi được token thu hồi vào Redis: ${err?.message}`);
        }
    }
}

export async function isTokenRevoked(jti?: string): Promise<boolean> {
    if (!jti) return false;
    const exp = local.get(jti);
    if (exp && exp > Date.now() / 1000) return true;
    if (isRedisReady()) {
        try {
            return (await redisClient.exists(KEY(jti))) === 1;
        } catch {
            return false;
        }
    }
    return false;
}
