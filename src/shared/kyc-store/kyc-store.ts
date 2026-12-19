import path from 'path';
import { config } from '../../app/config';
import { LocalKycStore } from './local-kyc-store';
import { S3KycStore } from './s3-kyc-store';

export interface KycObject {
    name: string;
    modifiedAt: number;
}

export interface KycStore {
    put(name: string, data: Buffer): Promise<void>;
    get(name: string): Promise<Buffer | null>;
    remove(name: string): Promise<void>;
    list(prefix?: string): Promise<KycObject[]>;
}

export const KYC_STORAGE_ROOT = path.resolve(process.cwd(), 'storage', 'kyc_private');

let store: KycStore | null = null;

export function getKycStore(): KycStore {
    if (store) return store;
    const { endpoint, bucket, accessKeyId, secretAccessKey } = config.kycS3;
    const values = [endpoint, bucket, accessKeyId, secretAccessKey];
    if (values.some(Boolean) && !values.every(Boolean)) {
        throw new Error('Cấu hình KYC_S3_* chưa đủ: cần ENDPOINT, BUCKET, ACCESS_KEY_ID và SECRET_ACCESS_KEY.');
    }
    store = endpoint ? new S3KycStore(config.kycS3) : new LocalKycStore(KYC_STORAGE_ROOT);
    return store;
}
