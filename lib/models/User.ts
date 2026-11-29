import mongoose, { Schema, Document, Model } from "mongoose";

export interface IUserSettings {
  readReceipts: boolean;
  lastSeenVisible: boolean;
  theme: "light" | "dark" | "midnight" | "system";
  notificationSound: boolean;
  notificationPreview: boolean;
}

export interface IUser extends Document {
  name: string;
  email: string;
  username?: string;
  password?: string;
  image?: string;
  emailVerified: boolean;
  authProviders: string[];
  isOnline: boolean;
  lastSeen: Date;
  blockedUsers: mongoose.Types.ObjectId[];
  settings: IUserSettings;
  deleted: boolean;
  deletedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const userSettingsSchema = new Schema<IUserSettings>(
  {
    readReceipts: { type: Boolean, default: true },
    lastSeenVisible: { type: Boolean, default: true },
    theme: { type: String, enum: ["light", "dark", "midnight", "system"], default: "system" },
    notificationSound: { type: Boolean, default: true },
    notificationPreview: { type: Boolean, default: true },
  },
  { _id: false }
);

const userSchema = new Schema<IUser>(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    username: {
      type: String,
      unique: true,
      sparse: true,
      lowercase: true,
      trim: true,
      minlength: 3,
      maxlength: 30,
    },
    password: { type: String }, // optional for OAuth users
    image: { type: String },
    emailVerified: { type: Boolean, default: false },
    authProviders: { type: [String], default: ["credentials"] },
    isOnline: { type: Boolean, default: false },
    lastSeen: { type: Date, default: Date.now },
    blockedUsers: [{ type: Schema.Types.ObjectId, ref: "User" }],
    settings: { type: userSettingsSchema, default: () => ({}) },
    deleted: { type: Boolean, default: false },
    deletedAt: { type: Date },
  },
  { timestamps: true }
);

userSchema.index({ username: 1 }, { unique: true, sparse: true, collation: { locale: "en", strength: 2 } });

export const User: Model<IUser> = mongoose.models.User || mongoose.model<IUser>("User", userSchema);
