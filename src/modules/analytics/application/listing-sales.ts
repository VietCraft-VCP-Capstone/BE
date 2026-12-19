import mongoose from 'mongoose';
import { Order } from '../../order/infrastructure/models/order.model';
import { ProductEvent } from '../infrastructure/models/product-event.model';


export const SALES_WINDOW_DAYS = 30;

export interface ListingSales {
    views_30d: number;
    carts_30d: number;
    orders_30d: number;
    units_30d: number;
    revenue_30d: number;
}

const REAL_ORDER = { seed_ref: { $exists: false }, is_simulated: { $ne: true } };

export const EMPTY_SALES: ListingSales = { views_30d: 0, carts_30d: 0, orders_30d: 0, units_30d: 0, revenue_30d: 0 };

const toNumber = (value: unknown): number => {
    const n = Number(value?.toString?.() ?? value);
    return Number.isFinite(n) ? n : 0;
};

export async function salesByProduct(productIds: mongoose.Types.ObjectId[], endDaysAgo = 0): Promise<Map<string, ListingSales>> {
    const out = new Map<string, ListingSales>();
    if (productIds.length === 0) return out;
    const until = new Date(Date.now() - endDaysAgo * 86_400_000);
    const since = new Date(until.getTime() - SALES_WINDOW_DAYS * 86_400_000);
    const window = { $gte: since, $lt: until };
    const slot = (id: unknown) => {
        const key = String(id);
        if (!out.has(key)) out.set(key, { ...EMPTY_SALES });
        return out.get(key)!;
    };

    const [orderRows, eventRows] = await Promise.all([
        Order.aggregate([
            { $match: { ...REAL_ORDER, 'items.product_id': { $in: productIds }, order_status: { $ne: 'CANCELLED' }, created_at: window } },
            { $unwind: '$items' },
            { $match: { 'items.product_id': { $in: productIds } } },
            {
                $group: {
                    _id: '$items.product_id',
                    orders: { $addToSet: '$_id' },
                    units: { $sum: '$items.quantity' },
                    revenue: { $sum: { $multiply: ['$items.quantity', { $toDouble: { $ifNull: ['$items.retail_price', 0] } }] } },
                },
            },
            { $project: { orders: { $size: '$orders' }, units: 1, revenue: 1 } },
        ]),
        ProductEvent.aggregate([
            { $match: { product_id: { $in: productIds }, event_type: { $in: ['view', 'add_to_cart'] }, created_at: window } },
            { $group: { _id: { product: '$product_id', type: '$event_type' }, n: { $sum: 1 } } },
        ]),
    ]);

    for (const row of orderRows) {
        const s = slot(row._id);
        s.orders_30d = row.orders;
        s.units_30d = row.units;
        s.revenue_30d = Math.round(toNumber(row.revenue));
    }
    for (const row of eventRows) {
        const s = slot(row._id.product);
        if (row._id.type === 'view') s.views_30d = row.n;
        else s.carts_30d = row.n;
    }
    return out;
}
