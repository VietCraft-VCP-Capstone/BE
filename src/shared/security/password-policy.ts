/**
 * Chính sách mật khẩu dùng chung cho đăng ký, đặt lại và đổi mật khẩu.
 * Danh sách mật khẩu phổ biến rút gọn (các mật khẩu hay gặp trong các vụ lộ dữ liệu, kể cả biến thể tiếng Việt).
 */
const COMMON_PASSWORDS = new Set([
    '12345678', '123456789', '1234567890', '123123123', '11111111', '00000000', '88888888', '66666666',
    '12341234', '87654321', '11223344', '01234567', 'password', 'password1', 'password123', 'passw0rd',
    'qwerty123', 'qwertyuiop', 'abc12345', 'abcd1234', 'a1234567', 'aa123456', 'admin123', 'admin1234',
    'iloveyou', 'iloveyou1', 'matkhau', 'matkhau1', 'matkhau123', 'anhyeuem', 'anhyeuem1', 'emyeuanh',
    'vietnam1', 'vietnam123', 'vietcraft', 'vietcraft1', 'vietcraft123', 'zxcvbnm1', 'asdfghjk', '1q2w3e4r',
    '1qaz2wsx', 'qwerty12', 'welcome1', 'letmein1', 'sunshine1', 'football1', 'baseball1', 'superman1',
]);

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;

/** Trả về thông báo lỗi (tiếng Việt) nếu mật khẩu không đạt, ngược lại null. */
export function passwordPolicyError(password: string): string | null {
    if (password.length < MIN_PASSWORD_LENGTH) {
        return `Mật khẩu phải có ít nhất ${MIN_PASSWORD_LENGTH} ký tự.`;
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
        return `Mật khẩu tối đa ${MAX_PASSWORD_LENGTH} ký tự.`;
    }
    if (!/\p{L}/u.test(password) || !/\d/.test(password)) {
        return 'Mật khẩu phải có cả chữ cái và chữ số.';
    }
    if (COMMON_PASSWORDS.has(password.toLowerCase())) {
        return 'Mật khẩu này quá phổ biến và dễ bị đoán. Vui lòng chọn mật khẩu khác.';
    }
    return null;
}
