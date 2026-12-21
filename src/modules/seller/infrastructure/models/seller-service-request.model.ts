import { Schema, model } from 'mongoose';

export const SELLER_REQUEST_TYPES = ['ACCESS', 'CORRECTION', 'RESTRICTION', 'WITHDRAWAL', 'DELETION', 'COMPLAINT'] as const;

const SellerServiceRequestSchema = new Schema({
    user_id: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: { type: String, enum: SELLER_REQUEST_TYPES, required: true },
    message: { type: String, required: true, maxlength: 2000 },
    status: { type: String, enum: ['OPEN', 'CLOSED'], default: 'OPEN' },
    response: { type: String, maxlength: 2000 },
    responded_at: { type: Date },
    responded_by: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } });

export const SellerServiceRequest = model('SellerServiceRequest', SellerServiceRequestSchema);
