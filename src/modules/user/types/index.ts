import mongoose, { Document } from "mongoose";

export interface IAddress {
    id?: mongoose.Types.ObjectId;
    recipient_name: string;
    phone: string;
    address_detail: string;
    province_id: string;
    district_id?: string; // cấp quận/huyện đã bỏ sau sáp nhập 01/07/2025, chỉ còn ở dữ liệu cũ
    ward_code: string;
    needs_update?: boolean; // địa chỉ cũ chưa ánh xạ được sang đơn vị hành chính mới
    is_default: boolean;
}

export interface INotificationSettings {
    in_app: boolean;
    push: boolean;
    email: boolean;
}

export interface IUser extends Document {
    email: string;
    password_hash: string;
    role: 'BUYER' | 'SELLER' | 'ADMIN';
    is_locked: boolean;
    token_version?: number;
    full_name: string;
    avatar?: string;
    phone?: string;
    is_phone_verified?: boolean;
    is_email_verified?: boolean;
    seller_status?: 'NONE' | 'PENDING' | 'APPROVED' | 'REJECTED';
    seller_application_id?: mongoose.Types.ObjectId;
    identity_card_number?: string;
    tax_code?: string;
    addresses: IAddress[];
    notification_settings: INotificationSettings;
    wishlist: mongoose.Types.ObjectId[];
    created_at: Date;
    updated_at: Date;
}
