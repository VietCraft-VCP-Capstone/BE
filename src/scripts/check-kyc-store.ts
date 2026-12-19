import { config } from '../app/config';
import { getKycStore } from '../shared/kyc-store/kyc-store';
import { decryptBuffer, encryptBuffer } from '../shared/utils/crypto.service';

async function main() {
    console.log('Kho:', config.kycS3.endpoint ? `S3/R2 bucket ${config.kycS3.bucket}` : 'ổ đĩa local');
    const store = getKycStore();
    const name = `kyc_healthcheck_${Date.now()}.png`;
    const sample = Buffer.from('anh gia de kiem tra');
    await store.put(name, encryptBuffer(sample));
    try {
        const saved = await store.get(name);
        if (!saved || saved.includes(sample) || !decryptBuffer(saved).equals(sample)) throw new Error('Đọc lại không khớp');
        if (!(await store.list(name)).length) throw new Error('Không liệt kê được file');
    } finally {
        await store.remove(name);
    }
    if (await store.get(name)) throw new Error('Không xóa được file');
    console.log('OK: ghi, đọc, giải mã, liệt kê và xóa đều chạy.');
}

main().then(() => process.exit(0)).catch(err => {
    console.error('LỖI:', err.name, err.message);
    process.exit(1);
});
