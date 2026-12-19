import { NextFunction, Response } from 'express';
import { AuthenticatedRequest } from './auth.middleware';
import { logger } from '../../shared/utils/logger';

const SWEEP_AT = 1000;

export function userRateLimit(max: number, windowMs: number, message: string,
    keyOf?: (req: AuthenticatedRequest) => string | undefined) {
    const hits = new Map<string, { count: number; resetAt: number }>();

    return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
        const now = Date.now();
        if (hits.size > SWEEP_AT) {
            for (const [key, hit] of hits) if (hit.resetAt <= now) hits.delete(key);
        }

        const key = keyOf?.(req) || req.user?.id || req.ip || 'anonymous';
        let hit = hits.get(key);
        if (!hit || hit.resetAt <= now) {
            hit = { count: 0, resetAt: now + windowMs };
            hits.set(key, hit);
        }

        if (++hit.count > max) {
            if (hit.count === max + 1) {
                // Ghi một lần mỗi cửa sổ cho mỗi khoá (không spam log); khoá email được che.
                const shownKey = key.startsWith('email:') ? `email:${key.slice(6, 7)}***${key.slice(key.indexOf('@'))}` : key;
                logger.warn(`[RATE LIMIT] ${req.method} ${req.originalUrl.split('?')[0]} key=${shownKey} ip=${req.ip}`);
            }
            res.setHeader('Retry-After', Math.ceil((hit.resetAt - now) / 1000));
            return res.status(429).json({ error: 'rate_limited', message });
        }
        next();
    };
}
