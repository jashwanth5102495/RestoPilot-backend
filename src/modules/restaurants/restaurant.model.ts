import mongoose, { Document, Schema, Types } from 'mongoose';

export enum RestaurantStatus {
  ACTIVE = 'ACTIVE',
  SUSPENDED = 'SUSPENDED',
  INACTIVE = 'INACTIVE'
}

export enum SubscriptionStatus {
  ACTIVE = 'ACTIVE',
  EXPIRED = 'EXPIRED',
  PENDING = 'PENDING'
}

export interface IRestaurant extends Document {
  name: string;
  ownerId?: Types.ObjectId; // References the main OWNER user
  phone: string;
  email: string;
  address: string;
  city: string;
  state: string;
  pincode: string;
  gstNumber?: string;
  restaurantType: string;
  logo?: string;
  openingTime?: string;
  closingTime?: string;
  status: RestaurantStatus;
  currency: string;
  timezone: string;
  isOnlineOrderingEnabled: boolean;
  onlineSlug?: string;
  isWaiterOrderingEnabled: boolean;
  waiterSlug?: string;
  isBillingEnabled: boolean;
  billingSlug?: string;
  isKdsEnabled: boolean;
  kdsSlug?: string;
  isInventoryEnabled: boolean;
  inventorySlug?: string;
  isTableQrEnabled: boolean;
  tableQrSlug?: string;
  isTablesEnabled: boolean;
  isRecipesEnabled: boolean;
  isReportsEnabled: boolean;
  isNotificationsEnabled: boolean;
  isBranchesEnabled: boolean;
  subscriptionStatus: SubscriptionStatus;
  subscriptionExpiresAt?: Date;
  parentRestaurantId?: Types.ObjectId;
  inventoryCheckFrequency: 'DAILY' | 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY';
  inventoryCheckSnoozedUntil?: Date;
  notificationSettings?: {
    telegramChatId?: string;
    scheduledTime?: string;
    enabled?: boolean;
    shift1Enabled?: boolean;
    shift1StartTime?: string;
    shift1EndTime?: string;
    shift1SendTime?: string;
    shift2Enabled?: boolean;
    shift2StartTime?: string;
    shift2EndTime?: string;
    shift2SendTime?: string;
    whatsappEnabled?: boolean;
    whatsappPhoneNumber?: string;
    notificationChannel?: 'WHATSAPP' | 'TELEGRAM' | 'BOTH' | 'APP' | 'ALL';
  };
  tableCount: number;
  dynamicPricing?: {
    enabled: boolean;
    startTime: string;
    endTime: string;
    percentage: number;
  };
  createdAt: Date;
  updatedAt: Date;
}

const RestaurantSchema = new Schema<IRestaurant>(
  {
    name: { type: String, required: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User' },
    phone: { type: String, required: true },
    email: { type: String, required: true, lowercase: true },
    address: { type: String, required: true },
    city: { type: String, required: true },
    state: { type: String, required: true },
    pincode: { type: String, required: true },
    gstNumber: { type: String },
    restaurantType: { type: String, required: true },
    logo: { type: String },
    openingTime: { type: String },
    closingTime: { type: String },
    status: { type: String, enum: Object.values(RestaurantStatus), default: RestaurantStatus.ACTIVE },
    currency: { type: String, default: 'INR' },
    timezone: { type: String, default: 'Asia/Kolkata' },
    isOnlineOrderingEnabled: { type: Boolean, default: true },
    onlineSlug: { type: String, lowercase: true, trim: true },
    isWaiterOrderingEnabled: { type: Boolean, default: true },
    waiterSlug: { type: String, lowercase: true, trim: true },
    isBillingEnabled: { type: Boolean, default: true },
    billingSlug: { type: String, lowercase: true, trim: true },
    isKdsEnabled: { type: Boolean, default: true },
    kdsSlug: { type: String, lowercase: true, trim: true },
    isInventoryEnabled: { type: Boolean, default: true },
    inventorySlug: { type: String, lowercase: true, trim: true },
    isTableQrEnabled: { type: Boolean, default: true },
    tableQrSlug: { type: String, lowercase: true, trim: true },
    isTablesEnabled: { type: Boolean, default: true },
    isRecipesEnabled: { type: Boolean, default: true },
    isReportsEnabled: { type: Boolean, default: true },
    isNotificationsEnabled: { type: Boolean, default: true },
    isBranchesEnabled: { type: Boolean, default: true },
    subscriptionStatus: { type: String, enum: Object.values(SubscriptionStatus), default: SubscriptionStatus.PENDING },
    subscriptionExpiresAt: { type: Date },
    parentRestaurantId: { type: Schema.Types.ObjectId, ref: 'Restaurant' },
    inventoryCheckFrequency: { type: String, enum: ['DAILY', 'WEEKLY', 'BIWEEKLY', 'MONTHLY'], default: 'WEEKLY' },
    inventoryCheckSnoozedUntil: { type: Date },
    notificationSettings: {
      telegramChatId: { type: String },
      scheduledTime: { type: String, default: '23:30' },
      enabled: { type: Boolean, default: false },
      shift1Enabled: { type: Boolean, default: true },
      shift1StartTime: { type: String, default: '10:00' },
      shift1EndTime: { type: String, default: '23:30' },
      shift1SendTime: { type: String, default: '23:30' },
      shift2Enabled: { type: Boolean, default: true },
      shift2StartTime: { type: String, default: '23:31' },
      shift2EndTime: { type: String, default: '09:59' },
      shift2SendTime: { type: String, default: '10:00' },
      whatsappEnabled: { type: Boolean, default: true },
      whatsappPhoneNumber: { type: String },
      notificationChannel: { type: String, enum: ['WHATSAPP', 'TELEGRAM', 'BOTH', 'APP', 'ALL'], default: 'WHATSAPP' },
    },
    tableCount: { type: Number, default: 0, min: 0 },
    dynamicPricing: {
      enabled: { type: Boolean, default: false },
      startTime: { type: String },
      endTime: { type: String },
      percentage: { type: Number, default: 0 }
    }
  },
  { timestamps: true }
);

RestaurantSchema.index({ onlineSlug: 1 }, { unique: true, sparse: true });
RestaurantSchema.index({ waiterSlug: 1 }, { unique: true, sparse: true });
RestaurantSchema.index({ billingSlug: 1 }, { unique: true, sparse: true });
RestaurantSchema.index({ kdsSlug: 1 }, { unique: true, sparse: true });
RestaurantSchema.index({ inventorySlug: 1 }, { unique: true, sparse: true });
RestaurantSchema.index({ tableQrSlug: 1 }, { unique: true, sparse: true });
RestaurantSchema.index({ parentRestaurantId: 1 });

export const Restaurant = mongoose.model<IRestaurant>('Restaurant', RestaurantSchema);
