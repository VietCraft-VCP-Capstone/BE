/** Che email khi ghi log: "nguyenvan@gmail.com" -> "n***@gmail.com". */
export function maskEmail(email?: string | null): string {
    const value = String(email || '');
    const at = value.indexOf('@');
    if (at < 1) return '***';
    return `${value[0]}***${value.slice(at)}`;
}
