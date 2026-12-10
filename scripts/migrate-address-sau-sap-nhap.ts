// Chuyển địa chỉ đã lưu (63 tỉnh, quận/huyện, phường/xã cũ) sang đơn vị hành chính sau sáp nhập 01/07/2025
// (34 tỉnh/thành, không còn quận/huyện), ánh xạ theo TÊN, không đoán: xã/phường nào không khớp chắc chắn thì để trống và gắn cờ.
//
// Usage:
//   npx ts-node scripts/migrate-address-sau-sap-nhap.ts --check   # không cần DB: kiểm tra bảng ánh xạ tỉnh với API
//   npx ts-node scripts/migrate-address-sau-sap-nhap.ts           # chạy thử trên DB, chỉ in thống kê
//   npx ts-node scripts/migrate-address-sau-sap-nhap.ts --apply   # ghi thật (BACKUP DB TRƯỚC)
//
// Phạm vi: users.addresses, seller_applications.shop_info.pickup_address, shops.settings.shipping.
// KHÔNG đụng vào orders: đơn đã đặt là lịch sử giao hàng, mã tỉnh/xã cũ ở đó vẫn đúng với thời điểm đặt.
// Chạy lại nhiều lần được: chỉ xử lý bản ghi còn district_id (xử lý xong thì district_id bị xóa).
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.join(__dirname, '../.env') });

const DB_NAME = 'vietcraft';
const API_V1 = 'https://provinces.open-api.vn/api';
const API_V2 = 'https://provinces.open-api.vn/api/v2';

// Tên tỉnh MỚI -> các tỉnh CŨ được sáp nhập vào (Nghị quyết 202/2025/QH15). Tỉnh không có ở đây giữ nguyên tên.
const MERGED_FROM: Record<string, string[]> = {
    'Tuyên Quang': ['Hà Giang'],
    'Lào Cai': ['Yên Bái'],
    'Thái Nguyên': ['Bắc Kạn'],
    'Phú Thọ': ['Vĩnh Phúc', 'Hòa Bình'],
    'Bắc Ninh': ['Bắc Giang'],
    'Hưng Yên': ['Thái Bình'],
    'Hải Phòng': ['Hải Dương'],
    'Ninh Bình': ['Hà Nam', 'Nam Định'],
    'Quảng Trị': ['Quảng Bình'],
    'Đà Nẵng': ['Quảng Nam'],
    'Quảng Ngãi': ['Kon Tum'],
    'Gia Lai': ['Bình Định'],
    'Khánh Hòa': ['Ninh Thuận'],
    'Lâm Đồng': ['Đắk Nông', 'Bình Thuận'],
    'Đắk Lắk': ['Phú Yên'],
    'Hồ Chí Minh': ['Bình Dương', 'Bà Rịa - Vũng Tàu'],
    'Đồng Nai': ['Bình Phước'],
    'Tây Ninh': ['Long An'],
    'Cần Thơ': ['Sóc Trăng', 'Hậu Giang'],
    'Vĩnh Long': ['Bến Tre', 'Trà Vinh'],
    'Đồng Tháp': ['Tiền Giang'],
    'Cà Mau': ['Bạc Liêu'],
    'An Giang': ['Kiên Giang'],
};
const RENAMED: Record<string, string> = { 'thua thien hue': 'hue' };

type Opt = { code: string; name: string };

function norm(s: string): string {
    return (s || '')
        .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D')
        .toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
        .replace(/^(thanh pho|tinh|quan|huyen|thi xa|thi tran|phuong|xa|dac khu)\s+/, '');
}

async function getJson(url: string): Promise<any> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
    return res.json();
}

// Khớp tên khi và chỉ khi có đúng 1 ứng viên.
function uniqueByName(list: Opt[], name: string): Opt | undefined {
    const t = norm(name);
    if (!t) return undefined;
    const hits = list.filter(o => norm(o.name) === t);
    return hits.length === 1 ? hits[0] : undefined;
}

class Resolver {
    newProvinces: Opt[] = [];
    oldProvinces: Opt[] = [];
    private oldToNew = new Map<string, Opt>(); // mã tỉnh cũ -> tỉnh mới
    private wardsOfProvince = new Map<string, Opt[]>();
    private oldWardName = new Map<string, string | null>();

    async init() {
        this.newProvinces = (await getJson(`${API_V2}/p/`)).map((p: any) => ({ code: String(p.code), name: p.name }));
        this.oldProvinces = (await getJson(`${API_V1}/p/`)).map((p: any) => ({ code: String(p.code), name: p.name }));
        const unresolved: string[] = [];
        for (const old of this.oldProvinces) {
            const n = this.mapProvinceName(old.name);
            if (n) this.oldToNew.set(old.code, n); else unresolved.push(old.name);
        }
        const badTargets = Object.keys(MERGED_FROM).filter(k => !uniqueByName(this.newProvinces, k));
        if (unresolved.length || badTargets.length || this.newProvinces.length !== 34) {
            throw new Error(`Bảng ánh xạ tỉnh chưa khớp API: không ánh xạ được [${unresolved}], đích không có [${badTargets}], số tỉnh mới ${this.newProvinces.length}`);
        }
    }

    // Tên tỉnh cũ (có hoặc không tiền tố) -> tỉnh mới
    mapProvinceName(oldName: string): Opt | undefined {
        const t = norm(oldName);
        for (const [newName, olds] of Object.entries(MERGED_FROM)) {
            if (olds.some(o => norm(o) === t)) return uniqueByName(this.newProvinces, newName);
        }
        return uniqueByName(this.newProvinces, RENAMED[t] || oldName);
    }

    mapProvinceCode(oldCode: string): Opt | undefined {
        return this.oldToNew.get(String(oldCode));
    }

    async wards(provinceCode: string): Promise<Opt[]> {
        let w = this.wardsOfProvince.get(provinceCode);
        if (!w) {
            const data = await getJson(`${API_V2}/p/${provinceCode}?depth=2`);
            w = (data.wards || []).map((x: any) => ({ code: String(x.code), name: x.name }));
            this.wardsOfProvince.set(provinceCode, w!);
        }
        return w!;
    }

    async oldWardNameOf(oldWardCode: string): Promise<string | null> {
        if (!this.oldWardName.has(oldWardCode)) {
            try { this.oldWardName.set(oldWardCode, (await getJson(`${API_V1}/w/${oldWardCode}`)).name); }
            catch { this.oldWardName.set(oldWardCode, null); }
        }
        return this.oldWardName.get(oldWardCode)!;
    }

    // Xã/phường mới trùng tên duy nhất trong tỉnh mới thì nhận, còn lại bỏ trống (xã/phường đã sáp nhập/đổi tên không đoán).
    async matchWard(newProvinceCode: string, oldWardName: string | null): Promise<Opt | undefined> {
        if (!oldWardName) return undefined;
        return uniqueByName(await this.wards(newProvinceCode), oldWardName);
    }
}

const stats: Record<string, number> = {};
const bump = (k: string) => { stats[k] = (stats[k] || 0) + 1; };

async function main() {
    const apply = process.argv.includes('--apply');
    const checkOnly = process.argv.includes('--check');
    const r = new Resolver();
    await r.init();
    console.log(`Bảng ánh xạ tỉnh khớp API: ${r.oldProvinces.length} tỉnh cũ -> ${r.newProvinces.length} tỉnh mới.`);
    if (checkOnly) {
        const hcm = r.mapProvinceCode('79')!;
        const name = await r.oldWardNameOf('26734');
        const w = await r.matchWard(hcm.code, name);
        console.log(`Ví dụ: tỉnh cũ 79 -> ${hcm.name}; phường cũ 26734 "${name}" -> ${w ? `${w.name} (${w.code})` : 'không khớp chắc chắn, người dùng chọn lại'}`);
        console.log(`Ví dụ: "Tỉnh Bình Dương" -> ${r.mapProvinceName('Tỉnh Bình Dương')?.name}; "Thừa Thiên Huế" -> ${r.mapProvinceName('Tỉnh Thừa Thiên Huế')?.name}`);
        return;
    }

    const uri = process.env.MONGO_URI || '';
    console.log(`Host: ${uri.split('@').pop()?.split(/[/?]/)[0]} | DB: ${DB_NAME} | ${apply ? 'APPLY' : 'DRY-RUN'}`);
    await mongoose.connect(uri, { autoIndex: false });
    const db = mongoose.connection.useDb(DB_NAME).db!;

    // 1) Địa chỉ người mua: lưu mã tỉnh/xã (province_id, ward_code) + chuỗi address_detail "đường, xã, huyện, tỉnh"
    for (const user of await db.collection('users').find({ 'addresses.district_id': { $exists: true } }).toArray()) {
        let changed = false;
        for (const a of user.addresses || []) {
            if (!a.district_id) continue;
            const prov = r.mapProvinceCode(String(a.province_id));
            const street = String(a.address_detail || '').split(',')[0].trim();
            const ward = prov ? await r.matchWard(prov.code, await r.oldWardNameOf(String(a.ward_code))) : undefined;
            if (prov && ward) {
                a.province_id = prov.code; a.ward_code = ward.code; a.needs_update = false;
                a.address_detail = [street, ward.name, prov.name].filter(Boolean).join(', ');
                bump('users.addresses: ánh xạ đủ');
            } else {
                // Không ánh xạ chắc chắn: giữ nguyên chữ địa chỉ cũ để người dùng đối chiếu, bắt chọn lại.
                a.province_id = prov ? prov.code : ''; a.ward_code = ''; a.needs_update = true;
                bump('users.addresses: cần người dùng chọn lại');
            }
            delete a.district_id;
            changed = true;
        }
        if (changed && apply) await db.collection('users').updateOne({ _id: user._id }, { $set: { addresses: user.addresses } });
    }

    // 2) Hồ sơ đăng ký seller: pickup_address lưu TÊN trong province_id / ward_code
    for (const app of await db.collection('seller_applications').find({ 'shop_info.pickup_address.district_id': { $exists: true } }).toArray()) {
        const p = app.shop_info.pickup_address;
        if (!p.district_id) continue;
        const prov = r.mapProvinceName(String(p.province_id)) || r.mapProvinceCode(String(p.province_id));
        const rawWard = String(p.ward_code || '');
        const wardName = /^\d+$/.test(rawWard) ? await r.oldWardNameOf(rawWard) : rawWard;
        const ward = prov ? await r.matchWard(prov.code, wardName) : undefined;
        const $set: any = { 'shop_info.pickup_address.province_id': prov ? prov.name : p.province_id, 'shop_info.pickup_address.ward_code': ward ? ward.name : '' };
        bump(prov && ward ? 'seller_applications: ánh xạ đủ' : 'seller_applications: xã/phường để trống');
        if (apply) await db.collection('seller_applications').updateOne({ _id: app._id }, { $set, $unset: { 'shop_info.pickup_address.district_id': '' } });
    }

    // 3) Kho của shop (cài đặt vận chuyển): lưu tên tỉnh/xã dạng chữ, tên tỉnh dùng để tính phí nội tỉnh/nội vùng
    for (const shop of await db.collection('shops').find({ 'settings.shipping.district': { $exists: true } }).toArray()) {
        const s = shop.settings.shipping;
        const prov = s.province ? r.mapProvinceName(String(s.province)) : undefined;
        const ward = prov && s.ward ? await r.matchWard(prov.code, String(s.ward)) : undefined;
        const $set: any = {};
        if (prov) $set['settings.shipping.province'] = prov.name;
        $set['settings.shipping.ward'] = ward ? ward.name : '';
        bump(prov && ward ? 'shops.settings.shipping: ánh xạ đủ' : 'shops.settings.shipping: xã/phường để trống');
        if (apply) await db.collection('shops').updateOne({ _id: shop._id }, { $set, $unset: { 'settings.shipping.district': '' } });
    }

    console.log(stats);
    if (!apply) console.log('DRY-RUN: chưa ghi gì. Thêm --apply để ghi (backup DB trước).');
    await mongoose.disconnect();
}

main().catch(async err => {
    console.error(`Error: ${err instanceof Error ? err.message : err}`);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
