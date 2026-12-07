import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IOwnerNotification extends Document {
  restaurantId: Types.ObjectId;
  shiftKey: 'SHIFT_1' | 'SHIFT_2' | 'CUSTOM';
  cycleDate: string;
  title: string;
  shortSummary: string;
  message: string;
  startTime: Date;
  endTime: Date;
  reportData?: any;
  readByUserIds: string[];
  createdAt: Date;
  updatedAt: Date;
}

const OwnerNotificationSchema = new Schema<IOwnerNotification>(
  {
    restaurantId: { type: Schema.Types.ObjectId, ref: 'Restaurant', required: true, index: true },
    shiftKey: { type: String, enum: ['SHIFT_1', 'SHIFT_2', 'CUSTOM'], default: 'SHIFT_1' },
    cycleDate: { type: String, required: true },
    title: { type: String, required: true },
    shortSummary: { type: String, required: true },
    message: { type: String, required: true },
    startTime: { type: Date, required: true },
    endTime: { type: Date, required: true },
    reportData: { type: Schema.Types.Mixed },
    readByUserIds: { type: [String], default: [] },
  },
  { timestamps: true }
);

OwnerNotificationSchema.index({ restaurantId: 1, createdAt: -1 });

export const OwnerNotification = mongoose.model<IOwnerNotification>(
  'OwnerNotification',
  OwnerNotificationSchema,
  'owner_notifications'
);
