import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IShiftReportLog extends Document {
  restaurantId: Types.ObjectId;
  shiftKey: 'SHIFT_1' | 'SHIFT_2';
  cycleDate: string; // YYYY-MM-DD in restaurant timezone
  channel: string;
  status: 'SENT' | 'FAILED';
  deliveredChannels: string[];
  errorMessage?: string;
  attempts: number;
  sentAt?: Date;
  lastAttemptAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ShiftReportLogSchema = new Schema<IShiftReportLog>(
  {
    restaurantId: { type: Schema.Types.ObjectId, ref: 'Restaurant', required: true },
    shiftKey: { type: String, enum: ['SHIFT_1', 'SHIFT_2'], required: true },
    cycleDate: { type: String, required: true },
    channel: { type: String, default: 'WHATSAPP' },
    status: { type: String, enum: ['SENT', 'FAILED'], required: true },
    deliveredChannels: { type: [String], default: [] },
    errorMessage: { type: String },
    attempts: { type: Number, default: 1 },
    sentAt: { type: Date },
    lastAttemptAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

ShiftReportLogSchema.index({ restaurantId: 1, shiftKey: 1, cycleDate: 1 }, { unique: true });

export const ShiftReportLog = mongoose.model<IShiftReportLog>(
  'ShiftReportLog',
  ShiftReportLogSchema,
  'shift_report_logs'
);
