import fs from 'fs/promises';
import path from 'path';
import type { KycObject, KycStore } from './kyc-store';

const isMissing = (err: any) => err?.code === 'ENOENT';

export class LocalKycStore implements KycStore {
    constructor(private readonly root: string) {}

    async put(name: string, data: Buffer): Promise<void> {
        await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
        await fs.writeFile(path.join(this.root, name), data, { mode: 0o600 });
    }

    async get(name: string): Promise<Buffer | null> {
        try {
            return await fs.readFile(path.join(this.root, name));
        } catch (err) {
            if (isMissing(err)) return null;
            throw err;
        }
    }

    async remove(name: string): Promise<void> {
        await fs.rm(path.join(this.root, name), { force: true });
    }

    async list(prefix = ''): Promise<KycObject[]> {
        let names: string[];
        try {
            names = await fs.readdir(this.root);
        } catch (err) {
            if (isMissing(err)) return [];
            throw err;
        }
        const out: KycObject[] = [];
        for (const name of names.filter(n => n.startsWith(prefix))) {
            const stat = await fs.stat(path.join(this.root, name));
            if (stat.isFile()) out.push({ name, modifiedAt: stat.mtimeMs });
        }
        return out;
    }
}
