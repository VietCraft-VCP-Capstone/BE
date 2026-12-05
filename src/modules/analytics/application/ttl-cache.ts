type Entry<T> = { at: number; value: Promise<T>; refreshing?: boolean };

export class StaleCache<T> {
    private readonly map = new Map<string, Entry<T>>();

    constructor(private readonly ttlMs: number, private readonly max = 500, private readonly now = () => Date.now()) {}

    get(key: string, load: () => Promise<T>): Promise<T> {
        const hit = this.map.get(key);
        if (!hit) return this.fill(key, load);
        if (this.now() - hit.at >= this.ttlMs && !hit.refreshing) this.refresh(key, hit, load);
        return hit.value;
    }

    delete(key: string): void {
        this.map.delete(key);
    }

    private fill(key: string, load: () => Promise<T>): Promise<T> {
        if (this.map.size >= this.max) this.map.clear();
        const value = load();
        this.map.set(key, { at: this.now(), value });
        value.catch(() => this.map.delete(key));
        return value;
    }

    private refresh(key: string, hit: Entry<T>, load: () => Promise<T>): void {
        hit.refreshing = true;
        load()
            .then(v => this.map.set(key, { at: this.now(), value: Promise.resolve(v) }))
            .catch(() => { hit.refreshing = false; });
    }
}
