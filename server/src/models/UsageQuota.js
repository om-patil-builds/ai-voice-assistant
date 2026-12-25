import mongoose from 'mongoose';

const UsageQuotaSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      index: true,
    },
    dayKey: {
      type: String,
      required: true,
    },
    turnsUsed: {
      type: Number,
      default: 0,
    },
    sttRequests: {
      type: Number,
      default: 0,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

UsageQuotaSchema.index({ key: 1, dayKey: 1 }, { unique: true });
UsageQuotaSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const UsageQuota = mongoose.models.UsageQuota || mongoose.model('UsageQuota', UsageQuotaSchema);
