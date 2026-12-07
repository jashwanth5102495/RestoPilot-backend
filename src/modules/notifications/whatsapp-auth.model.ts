import mongoose, { Document, Schema } from 'mongoose';

export interface IWhatsAppAuthState extends Document {
  restaurantId: string;
  key: string;
  data: any;
  isCleared: boolean;
  clearedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const WhatsAppAuthStateSchema = new Schema<IWhatsAppAuthState>(
  {
    restaurantId: { type: String, required: true, index: true },
    key: { type: String, required: true },
    data: { type: Schema.Types.Mixed, default: null },
    isCleared: { type: Boolean, default: false },
    clearedAt: { type: Date },
  },
  { timestamps: true }
);

WhatsAppAuthStateSchema.index({ restaurantId: 1, key: 1 }, { unique: true });

export const WhatsAppAuthState = mongoose.model<IWhatsAppAuthState>(
  'WhatsAppAuthState',
  WhatsAppAuthStateSchema,
  'whatsapp_auth_states'
);
