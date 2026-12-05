import mongoose from 'mongoose';
import { ReputationService } from '../../seller/application/reputation.service';
import { Order } from '../infrastructure/models/order.model';
import { ReturnRequest } from '../infrastructure/models/return-request.model';
import { RefundRequest } from '../infrastructure/models/refund-request.model';

export function computeBuyerRisk(deliveredOrders: number, requests: number) {
    const disputeRate = deliveredOrders > 0
        ? Number(((requests / deliveredOrders) * 100).toFixed(1))
        : (requests > 0 ? 100 : 0);
    const flagged = deliveredOrders === 0 ? requests >= 3 : (disputeRate > 25 && requests >= 3);
    return { disputeRate, flagged };
}

export async function buildDisputeAuditProfile(sellerId: string, buyerId: string) {
    const buyer = String(buyerId);
    const [shop, delivered, returns, refunds] = await Promise.all([
        ReputationService.getShopRiskProfile(sellerId),
        Order.countDocuments({ buyer_id: buyer, order_status: 'DELIVERED' }).catch(() => 0),
        ReturnRequest.countDocuments({ buyer_id: buyer }).catch(() => 0),
        mongoose.Types.ObjectId.isValid(buyer) ? RefundRequest.countDocuments({ buyer_id: buyer }).catch(() => 0) : 0,
    ]);
    const requests = returns + refunds;
    const { disputeRate, flagged } = computeBuyerRisk(delivered, requests);
    return {
        shop,
        buyer: {
            buyer_id: buyer,
            total_delivered_orders: delivered,
            total_return_requests: requests,
            dispute_rate_pct: disputeRate,
            is_flagged_for_abuse: flagged,
        },
    };
}
