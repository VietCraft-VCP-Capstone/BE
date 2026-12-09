import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '../../../app/config';
import { User } from '../../user/infrastructure/models/user.model';
import { OtpVerification, IOtpVerification } from '../infrastructure/models/otp.model';
import { sendOtpEmail, sendResetPasswordEmail } from '../../../shared/utils/email.service';
import { passwordPolicyError } from '../../../shared/security/password-policy';
import { maskEmail } from '../../../shared/utils/mask';
import { logger } from '../../../shared/utils/logger';
import { revokeToken, sessionIdOf } from '../../../shared/security/token-revocation';

const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 30 * 1000;

export class AuthError extends Error {
    statusCode: number;
    code: string;
    errors?: string[];

    constructor(message: string, statusCode = 400, code = 'AUTH_ERROR', errors?: string[]) {
        super(message);
        this.name = 'AuthError';
        this.statusCode = statusCode;
        this.code = code;
        this.errors = errors;
    }
}

/** Role được phép TỰ đăng ký. ADMIN cố tình không nằm ở đây: không ai tự phong admin. */
// Chỉ tự đăng ký làm người mua: vai trò người bán chỉ có khi admin duyệt hồ sơ KYC (approveSellerApplication)
const SELF_SIGNUP_ROLES = ['BUYER'] as const;
type SelfSignupRole = typeof SELF_SIGNUP_ROLES[number];

function generateOtp(): string {
    return crypto.randomInt(100000, 1000000).toString();
}

/** Hash giả để so sánh khi email không tồn tại: thời gian phản hồi giống nhau, không dò được email qua timing. */
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 12);

const INVALID_CREDENTIALS = () =>
    new AuthError('Email hoặc mật khẩu không chính xác.', 401, 'INVALID_CREDENTIALS');

/** Email luôn được chuẩn hoá về lowercase: nếu không, 'A@x.com' và 'a@x.com'
 *  tạo ra hai tài khoản khác nhau và OTP tra theo email sẽ không khớp. */
export function normalizeEmail(email?: string): string {
    const value = String(email || '').trim().toLowerCase();
    if (!value) {
        throw new AuthError('Vui lòng nhập địa chỉ email.', 400, 'VALIDATION_ERROR');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
        throw new AuthError('Email không đúng định dạng (ví dụ: name@example.com).', 400, 'VALIDATION_ERROR');
    }
    return value;
}

export function assertPassword(password?: string): string {
    const value = String(password || '');
    if (!value) {
        throw new AuthError('Vui lòng nhập mật khẩu.', 400, 'VALIDATION_ERROR');
    }
    const policyError = passwordPolicyError(value);
    if (policyError) {
        throw new AuthError(policyError, 400, 'VALIDATION_ERROR');
    }
    return value;
}

/** Chỉ chấp nhận BUYER. Truyền SELLER/ADMIN (hay gì khác) là lỗi 400, không âm thầm hạ cấp. */
function normalizeSignupRole(role?: string): SelfSignupRole {
    const value = String(role || 'BUYER').trim().toUpperCase();
    if (!SELF_SIGNUP_ROLES.includes(value as SelfSignupRole)) {
        throw new AuthError('Vai trò đăng ký không hợp lệ. Tài khoản mới là người mua; muốn bán hàng hãy đăng ký người bán sau khi đăng nhập.', 400, 'VALIDATION_ERROR');
    }
    return value as SelfSignupRole;
}

function generateToken(payload: { id: string; email: string; role: string; tv?: number }) {
    // Normalize role to lowercase so it matches route guards (requireRole(['admin']))
    const normalized = { ...payload, role: String(payload.role || '').toLowerCase(), tv: payload.tv || 0 };
    // jti: định danh phiên, để /auth/logout thu hồi đúng token này (xem token-revocation.ts)
    return jwt.sign(normalized, config.jwtSecret, { expiresIn: '7d', jwtid: crypto.randomUUID() });
}

function authResponse(user: any) {
    const token = generateToken({ id: user._id.toString(), email: user.email, role: user.role, tv: user.token_version || 0 });
    return { token, user: { id: user._id, email: user.email, name: user.full_name, role: user.role } };
}

/**
 * Gửi email OTP thất bại: KHÔNG in mã ra log (ai đọc log cũng chiếm được tài khoản).
 * Chỉ in mã khi chạy máy dev và bật tường minh OTP_LOG_FALLBACK=1.
 */
function logOtpFallback(title: string, error: any, otp: string, email: string) {
    logger.error(`[OTP] ${title} cho ${maskEmail(email)}: ${error?.message || error}`);
    if (config.nodeEnv === 'development' && process.env.OTP_LOG_FALLBACK === '1') {
        console.warn(`[DEV ONLY] OTP cho ${email}: ${otp}`);
    }
}

export class AuthService {
    /** Tiêu thụ OTP đúng MỘT lần: xoá atomic ngay khi khớp mã.
     *  Nhờ vậy hai request song song chỉ có một request thắng (chống dùng lại + race). */
    private static async consumeOtp(
        email: string,
        code: string,
        purpose: 'REGISTER' | 'FORGOT_PASSWORD'
    ): Promise<IOtpVerification> {
        const cleanCode = String(code || '').trim();
        if (!cleanCode) {
            throw new AuthError('Vui lòng nhập mã OTP.', 400, 'VALIDATION_ERROR');
        }
        if (cleanCode.length !== 6) {
            throw new AuthError('Mã OTP phải có đúng 6 chữ số.', 400, 'VALIDATION_ERROR');
        }

        const pending = await OtpVerification.findOne({ email, purpose });
        if (!pending) {
            throw new AuthError('Không tìm thấy yêu cầu xác thực hoặc mã OTP đã hết hạn. Vui lòng bấm gửi lại mã.', 400, 'OTP_NOT_FOUND');
        }

        if (pending.expired_at.getTime() <= Date.now()) {
            await OtpVerification.deleteOne({ _id: pending._id });
            throw new AuthError('Mã OTP đã hết hạn. Vui lòng bấm gửi lại mã mới.', 400, 'OTP_EXPIRED');
        }

        if (pending.otp_code !== cleanCode) {
            const updated = await OtpVerification.findOneAndUpdate(
                { _id: pending._id },
                { $inc: { attempts: 1 } },
                { new: true }
            );
            const currentAttempts = updated?.attempts || 1;
            const remaining = Math.max(0, MAX_OTP_ATTEMPTS - currentAttempts);
            if (currentAttempts >= MAX_OTP_ATTEMPTS) {
                await OtpVerification.deleteOne({ _id: pending._id });
                throw new AuthError('Bạn đã nhập sai mã OTP quá 5 lần. Vui lòng yêu cầu gửi lại mã mới.', 400, 'MAX_ATTEMPTS_EXCEEDED');
            }
            throw new AuthError(`Mã OTP không chính xác. Bạn còn ${remaining} lần thử.`, 400, 'INVALID_OTP');
        }

        // Xoá có điều kiện: chỉ request ĐẦU TIÊN nhận deletedCount = 1,
        // request thứ hai (dùng lại mã / chạy song song) rơi vào nhánh lỗi.
        const consumed = await OtpVerification.deleteOne({ _id: pending._id, otp_code: pending.otp_code });
        if (consumed.deletedCount !== 1) {
            throw new AuthError('Mã OTP này đã được sử dụng. Vui lòng yêu cầu mã mới.', 400, 'OTP_ALREADY_USED');
        }
        return pending;
    }

    static async register(payload: { email: string; password: string; name: string; role?: string }) {
        const rawName = String(payload?.name || '').trim();
        if (!rawName) {
            throw new AuthError('Vui lòng nhập họ và tên.', 400, 'VALIDATION_ERROR');
        }
        if (rawName.length < 2) {
            throw new AuthError('Họ và tên phải có ít nhất 2 ký tự.', 400, 'VALIDATION_ERROR');
        }

        const email = normalizeEmail(payload?.email);
        const password = assertPassword(payload?.password);
        const role = normalizeSignupRole(payload?.role);

        const genericResult = { message: 'Đăng ký thành công. Vui lòng kiểm tra email để lấy mã xác thực OTP.', email };

        const password_hash = await bcrypt.hash(password, 12);

        // Email đã có tài khoản: trả cùng phản hồi như đăng ký mới (không để lộ email nào đã đăng ký).
        // Chủ email không nhận được OTP và có thể dùng "Quên mật khẩu".
        const existing = await User.findOne({ email });
        if (existing) {
            logger.info(`[AUTH] Đăng ký lại với email đã tồn tại ${maskEmail(email)}`);
            return genericResult;
        }

        const otp = generateOtp();
        const expired_at = new Date(Date.now() + OTP_TTL_MS);
        await OtpVerification.deleteMany({ email, purpose: 'REGISTER' });
        await OtpVerification.create({
            email,
            otp_code: otp,
            purpose: 'REGISTER',
            expired_at,
            temp_password_hash: password_hash,
            temp_full_name: rawName,
            temp_role: role,
            attempts: 0,
        });

        try {
            await sendOtpEmail(email, otp);
        } catch (error: any) {
            logOtpFallback('GỬI EMAIL THẤT BẠI', error, otp, email);
        }

        return genericResult;
    }

    static async verifyOtp(email: string, code: string) {
        const normalizedEmail = normalizeEmail(email);
        const cleanCode = String(code || '').trim();

        if (!cleanCode) {
            throw new AuthError('Vui lòng nhập mã OTP.', 400, 'VALIDATION_ERROR');
        }
        if (cleanCode.length !== 6) {
            throw new AuthError('Mã OTP phải có đúng 6 chữ số.', 400, 'VALIDATION_ERROR');
        }

        // Tiêu thụ OTP trước: chưa có mã đúng thì không trả lời gì về việc email đã có tài khoản hay chưa.
        const record = await this.consumeOtp(normalizedEmail, cleanCode, 'REGISTER');

        const existing = await User.findOne({ email: normalizedEmail });
        if (existing) {
            await OtpVerification.deleteMany({ email: normalizedEmail, purpose: 'REGISTER' });
            throw new AuthError('Tài khoản đã được xác thực trước đó. Vui lòng chuyển sang trang đăng nhập.', 400, 'ALREADY_VERIFIED');
        }

        if (!record.temp_password_hash || !record.temp_full_name) {
            throw new AuthError('Dữ liệu đăng ký không hợp lệ hoặc đã bị xóa. Vui lòng đăng ký lại từ đầu.', 400, 'INVALID_REGISTRATION_DATA');
        }

        const user = await User.create({
            email: normalizedEmail,
            password_hash: record.temp_password_hash,
            full_name: record.temp_full_name,
            role: record.temp_role || 'BUYER',
        });

        // Dọn nốt các mã còn lại của email này (nếu có)
        await OtpVerification.deleteMany({ email: normalizedEmail });

        return authResponse(user);
    }

    static async login(payload: { email: string; password: string }) {
        const rawEmail = String(payload?.email || '').trim();
        const rawPassword = String(payload?.password || '');

        if (!rawEmail) {
            throw new AuthError('Vui lòng nhập địa chỉ email.', 400, 'VALIDATION_ERROR');
        }
        if (!rawPassword) {
            throw new AuthError('Vui lòng nhập mật khẩu.', 400, 'VALIDATION_ERROR');
        }

        const email = normalizeEmail(rawEmail);

        // Mọi nhánh sai đều trả cùng mã và thông điệp, và luôn chạy một lần bcrypt (không dò email qua timing).
        const user = await User.findOne({ email });
        if (!user) {
            const pendingReg = await OtpVerification.findOne({ email, purpose: 'REGISTER' });
            const pendingHash = pendingReg?.temp_password_hash;
            const matchesPending = await bcrypt.compare(rawPassword, pendingHash || DUMMY_HASH);
            if (pendingHash && matchesPending) {
                // Chỉ người biết mật khẩu vừa đăng ký mới được biết tài khoản đang chờ OTP.
                throw new AuthError('Tài khoản chưa được kích hoạt. Vui lòng xác thực bằng mã OTP.', 401, 'USER_NOT_VERIFIED');
            }
            logger.warn(`[AUTH] Đăng nhập thất bại (không tồn tại) ${maskEmail(email)}`);
            throw INVALID_CREDENTIALS();
        }

        const valid = await bcrypt.compare(rawPassword, user.password_hash);
        if (!valid) {
            logger.warn(`[AUTH] Đăng nhập sai mật khẩu user=${user._id}`);
            throw INVALID_CREDENTIALS();
        }

        if (user.is_locked) {
            throw new AuthError('Tài khoản của bạn đã bị khóa. Vui lòng liên hệ quản trị viên để được hỗ trợ.', 403, 'ACCOUNT_LOCKED');
        }

        return authResponse(user);
    }

    static async googleAuth(accessToken: string) {
        if (!accessToken || !String(accessToken).trim()) {
            throw new AuthError('Thiếu access token Google.', 400, 'VALIDATION_ERROR');
        }

        if (!config.googleClientId) {
            throw new AuthError('Đăng nhập Google chưa được cấu hình.', 503, 'GOOGLE_NOT_CONFIGURED');
        }

        // tokeninfo trả về aud/azp của access token: chỉ nhận token được cấp cho CHÍNH ứng dụng này.
        // (userinfo chấp nhận token của bất kỳ ứng dụng OAuth nào -> app khác chiếm được tài khoản.)
        let res: globalThis.Response;
        try {
            res = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(String(accessToken).trim())}`);
        } catch {
            throw new AuthError('Không thể kết nối đến máy chủ Google để xác thực tài khoản.', 400, 'GOOGLE_CONNECTION_ERROR');
        }

        if (!res.ok) {
            throw new AuthError('Phiên đăng nhập Google đã hết hạn hoặc không hợp lệ. Vui lòng thử lại.', 401, 'INVALID_GOOGLE_TOKEN');
        }

        const info = (await res.json()) as any;
        const audience = String(info?.aud || info?.azp || '');
        if (audience !== config.googleClientId && String(info?.azp || '') !== config.googleClientId) {
            logger.warn(`[AUTH] Google token sai audience (aud=${audience.slice(0, 12)}...)`);
            throw new AuthError('Token Google không được cấp cho ứng dụng này.', 401, 'INVALID_GOOGLE_AUDIENCE');
        }
        if (!info?.email) {
            throw new AuthError('Không lấy được thông tin email từ tài khoản Google.', 400, 'GOOGLE_NO_EMAIL');
        }
        // Chỉ gộp/tạo tài khoản theo email khi Google đã xác minh email đó thuộc về người dùng.
        if (info.email_verified !== true && info.email_verified !== 'true') {
            throw new AuthError('Email Google chưa được xác minh.', 401, 'GOOGLE_EMAIL_NOT_VERIFIED');
        }

        const email = normalizeEmail(info.email);

        // tokeninfo không có tên/ảnh: lấy thêm từ userinfo (token đã được xác minh audience ở trên).
        let profile: any = {};
        try {
            const p = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
                headers: { Authorization: `Bearer ${String(accessToken).trim()}` },
            });
            if (p.ok) profile = await p.json();
        } catch {
            // không có tên/ảnh thì dùng email
        }
        if (profile?.sub && info.sub && profile.sub !== info.sub) {
            throw new AuthError('Phiên đăng nhập Google không hợp lệ.', 401, 'INVALID_GOOGLE_TOKEN');
        }

        let user = await User.findOne({ email });
        if (!user) {
            const password_hash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
            user = await User.create({ email, password_hash, full_name: profile.name || email, avatar: profile.picture, role: 'BUYER' });
            logger.info(`[AUTH] Tạo tài khoản qua Google user=${user._id}`);
        } else {
            logger.info(`[AUTH] Đăng nhập Google vào tài khoản có sẵn user=${user._id}`);
        }

        if (user.is_locked) {
            throw new AuthError('Tài khoản của bạn đã bị khóa. Vui lòng liên hệ quản trị viên để được hỗ trợ.', 403, 'ACCOUNT_LOCKED');
        }

        await OtpVerification.deleteMany({ email, purpose: 'REGISTER' });

        return authResponse(user);
    }

    static async resendOtp(email: string) {
        const normalizedEmail = normalizeEmail(email);

        const pending = await OtpVerification.findOne({ email: normalizedEmail, purpose: 'REGISTER' });
        const genericResult = { message: 'Nếu email đang chờ xác thực, mã OTP mới đã được gửi. Vui lòng kiểm tra hộp thư của bạn.' };

        // Không phân biệt "đã xác thực" và "không có yêu cầu" (tránh dò email).
        if (!pending) {
            return genericResult;
        }

        // Chống spam: Cooldown giữa các lần gửi lại
        const lastUpdated = pending.get('updated_at') as Date;
        if (lastUpdated && Date.now() - new Date(lastUpdated).getTime() < RESEND_COOLDOWN_MS) {
            const waitSeconds = Math.ceil((RESEND_COOLDOWN_MS - (Date.now() - new Date(lastUpdated).getTime())) / 1000);
            throw new AuthError(`Vui lòng đợi ${waitSeconds} giây trước khi yêu cầu gửi lại mã OTP mới.`, 429, 'RATE_LIMITED');
        }

        const otp = generateOtp();
        pending.otp_code = otp;
        pending.expired_at = new Date(Date.now() + OTP_TTL_MS);
        // Không đặt lại pending.attempts: gửi lại mã không được mở thêm lượt đoán.
        await pending.save();

        try {
            await sendOtpEmail(normalizedEmail, otp);
        } catch (error: any) {
            logOtpFallback('GỬI EMAIL THẤT BẠI', error, otp, normalizedEmail);
        }

        return genericResult;
    }

    static async forgotPassword(email: string) {
        const normalizedEmail = normalizeEmail(email);
        const genericResult = {
            message: 'Nếu email có tài khoản, mã xác thực đặt lại mật khẩu đã được gửi đến hộp thư của bạn.',
            email: normalizedEmail,
        };
        const user = await User.findOne({ email: normalizedEmail });
        if (!user || user.is_locked) {
            // Cùng phản hồi với email hợp lệ: không lộ email nào có tài khoản / bị khóa.
            logger.info(`[AUTH] Quên mật khẩu với email không hợp lệ hoặc bị khóa ${maskEmail(normalizedEmail)}`);
            return genericResult;
        }

        // Cooldown check
        const pending = await OtpVerification.findOne({ email: normalizedEmail, purpose: 'FORGOT_PASSWORD' });
        if (pending) {
            const lastUpdated = pending.get('updated_at') as Date;
            if (lastUpdated && Date.now() - new Date(lastUpdated).getTime() < RESEND_COOLDOWN_MS) {
                const waitSeconds = Math.ceil((RESEND_COOLDOWN_MS - (Date.now() - new Date(lastUpdated).getTime())) / 1000);
                throw new AuthError(`Vui lòng đợi ${waitSeconds} giây trước khi yêu cầu gửi mã mới.`, 429, 'RATE_LIMITED');
            }
        }

        const otp = generateOtp();
        const expired_at = new Date(Date.now() + OTP_TTL_MS);
        await OtpVerification.deleteMany({ email: normalizedEmail, purpose: 'FORGOT_PASSWORD' });
        await OtpVerification.create({
            email: normalizedEmail,
            otp_code: otp,
            purpose: 'FORGOT_PASSWORD',
            expired_at,
            attempts: 0,
        });

        try {
            await sendResetPasswordEmail(normalizedEmail, otp);
        } catch (error: any) {
            logOtpFallback('GỬI EMAIL ĐẶT LẠI MẬT KHẨU THẤT BẠI', error, otp, normalizedEmail);
        }

        return genericResult;
    }

    static async resetPassword(payload: { email: string; code: string; newPassword: string }) {
        const email = normalizeEmail(payload?.email);
        const code = String(payload?.code || '').trim();
        if (!code) {
            throw new AuthError('Vui lòng nhập mã OTP xác thực.', 400, 'VALIDATION_ERROR');
        }
        if (code.length !== 6) {
            throw new AuthError('Mã OTP phải có đúng 6 chữ số.', 400, 'VALIDATION_ERROR');
        }

        const newPassword = assertPassword(payload?.newPassword);

        // consumeOtp xoá mã ngay khi khớp -> mã reset chỉ dùng được đúng một lần.
        // Kiểm OTP trước khi tra tài khoản: không có mã đúng thì không biết gì về email.
        await this.consumeOtp(email, code, 'FORGOT_PASSWORD');

        const user = await User.findOne({ email });
        if (!user) {
            throw new AuthError('Tài khoản không tồn tại trong hệ thống.', 404, 'USER_NOT_FOUND');
        }
        if (user.is_locked) {
            throw new AuthError('Tài khoản của bạn đã bị khóa. Vui lòng liên hệ quản trị viên để được hỗ trợ.', 403, 'ACCOUNT_LOCKED');
        }

        user.password_hash = await bcrypt.hash(newPassword, 12);
        user.token_version = (user.token_version || 0) + 1;   // đăng xuất mọi phiên cũ (kể cả kẻ đã lấy được token)
        await user.save();

        // Dọn mọi mã còn lại của email này
        await OtpVerification.deleteMany({ email });

        return { message: 'Đặt lại mật khẩu thành công. Vui lòng đăng nhập bằng mật khẩu mới.' };
    }

    static async getAllUsers() {
        return User.find({}, { password_hash: 0 }).sort({ created_at: -1 });
    }

    static async toggleLockUser(userId: string, actor?: { id: string; ip?: string }) {
        const user = await User.findById(userId);
        if (!user) {
            throw new AuthError('Không tìm thấy người dùng.', 404, 'USER_NOT_FOUND');
        }
        user.is_locked = !user.is_locked;
        user.token_version = (user.token_version || 0) + 1;   // khóa là có hiệu lực ngay, không đợi token hết hạn
        await user.save();
        // Audit: ai khóa/mở khóa ai, lúc nào, từ đâu (không ghi dữ liệu cá nhân).
        logger.warn(`[AUDIT] admin=${actor?.id || 'unknown'} ip=${actor?.ip || '-'} action=${user.is_locked ? 'LOCK_USER' : 'UNLOCK_USER'} target=${user._id}`);
        // Chỉ trả trường cần cho giao diện quản trị, không bao giờ trả password_hash.
        return {
            _id: user._id,
            email: user.email,
            full_name: user.full_name,
            role: user.role,
            is_locked: user.is_locked,
        };
    }

    /** Đăng xuất phía máy chủ: thu hồi đúng token đang dùng (theo jti) đến khi nó hết hạn. */
    static async logout(token: string) {
        const decoded: any = jwt.decode(token);
        if (decoded?.exp) {
            await revokeToken(sessionIdOf(token, decoded), decoded.exp);
        }
        return { message: 'Đã đăng xuất.' };
    }

    /** Đăng xuất khỏi mọi thiết bị: tăng token_version, mọi token cũ hết hiệu lực. */
    static async logoutAll(userId: string) {
        await User.updateOne({ _id: userId }, { $inc: { token_version: 1 } });
        return { message: 'Đã đăng xuất khỏi tất cả thiết bị.' };
    }
}
