import mongoose, { Schema } from 'mongoose';

export interface IListingHealthSnapshot {
    product_id: mongoose.Types.ObjectId;
    date: Date;
    score: number | null;
    status: 'good' | 'needs_improvement' | 'poor' | null;
    axes: Record<string, number | null>;
    content_snapshot?: Record<string, unknown> | null;
    content_hash?: string;
    computed_at: Date;
    model_version: string;
}

const ListingHealthSnapshotSchema = new Schema<IListingHealthSnapshot>({
    product_id: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    date: { type: Date, required: true },
    score: { type: Number, default: null },
    status: { type: String, enum: ['good', 'needs_improvement', 'poor'], default: null },
    axes: { type: Schema.Types.Mixed, default: {} },
    content_snapshot: { type: Schema.Types.Mixed, default: null },
    content_hash: { type: String },
    computed_at: { type: Date, required: true },
    model_version: { type: String, required: true, default: 'health-5.0' },
});

ListingHealthSnapshotSchema.index({ product_id: 1, date: 1 }, { unique: true });
ListingHealthSnapshotSchema.index({ date: 1 }, { expireAfterSeconds: 34560000 });

export const ListingHealthSnapshot = mongoose.model<IListingHealthSnapshot>(
    'ListingHealthSnapshot',
    ListingHealthSnapshotSchema,
    'listing_health_snapshots'
);
