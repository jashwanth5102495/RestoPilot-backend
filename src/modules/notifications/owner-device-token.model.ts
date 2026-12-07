import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IOwnerDeviceToken extends Document {
  userId: Types.ObjectId;
  restaurantId: Types.ObjectId;
  expoPushToken: string;
  platform?: string;
  deviceName?: string;
  isActive: boolean;
  lastSeenAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const OwnerDeviceTokenSchema = new Schema<IOwnerDeviceToken>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    restaurantId: { type: Schema.Types.ObjectId, ref: 'Restaurant', required: true, index: true },
    expoPushToken: { type: String, required: true },
    platform: { type: String },
    deviceName: { type: String },
    isActive: { type: Boolean, default: true },
    lastSeenAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

OwnerDeviceTokenSchema.index({ userId: 1, restaurantId: 1, expoPushToken: 1 }, { unique: true });

export const OwnerDeviceToken = mongoose.model<IOwnerDeviceToken>(
  'OwnerDeviceToken',
  OwnerDeviceTokenSchema,
  'owner_device_tokens'
);
