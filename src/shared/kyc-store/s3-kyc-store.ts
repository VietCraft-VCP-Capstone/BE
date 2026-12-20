import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { KycObject, KycStore } from './kyc-store';

export interface S3KycConfig {
    endpoint: string;
    bucket: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
}

export class S3KycStore implements KycStore {
    private readonly client: S3Client;
    private readonly bucket: string;

    constructor(cfg: S3KycConfig) {
        this.bucket = cfg.bucket;
        this.client = new S3Client({
            endpoint: cfg.endpoint,
            region: cfg.region,
            forcePathStyle: true,
            requestChecksumCalculation: 'WHEN_REQUIRED',
            responseChecksumValidation: 'WHEN_REQUIRED',
            credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
        });
    }

    async put(name: string, data: Buffer): Promise<void> {
        await this.client.send(new PutObjectCommand({
            Bucket: this.bucket, Key: name, Body: data, ContentType: 'application/octet-stream',
        }));
    }

    async get(name: string): Promise<Buffer | null> {
        try {
            const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: name }));
            return res.Body ? Buffer.from(await res.Body.transformToByteArray()) : null;
        } catch (err: any) {
            if (err?.name === 'NoSuchKey') return null;
            throw err;
        }
    }

    async remove(name: string): Promise<void> {
        await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: name }));
    }

    async list(prefix = ''): Promise<KycObject[]> {
        const out: KycObject[] = [];
        let token: string | undefined;
        do {
            const page = await this.client.send(new ListObjectsV2Command({
                Bucket: this.bucket, Prefix: prefix, ContinuationToken: token,
            }));
            for (const o of page.Contents || []) {
                if (o.Key) out.push({ name: o.Key, modifiedAt: o.LastModified?.getTime() ?? Date.now() });
            }
            token = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (token);
        return out;
    }
}
