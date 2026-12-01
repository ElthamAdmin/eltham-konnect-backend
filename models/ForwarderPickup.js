const mongoose = require("mongoose");

const forwarderPickupSchema = new mongoose.Schema(
  {
    manifestNumber: { type: String, required: true, index: true },
    pickupDate: { type: String, required: true, index: true },
    expectedTrackingNumbers: [String],
    collectedTrackingNumbers: {
      type: [String],
      required: true,
      validate: (values) => values.length > 0,
    },
    extraTrackingNumbers: [String],
    recordedBy: { type: String, required: true },
  },
  { timestamps: true }
);

forwarderPickupSchema.index(
  { collectedTrackingNumbers: 1 },
  { unique: true }
);

module.exports = mongoose.model("ForwarderPickup", forwarderPickupSchema);