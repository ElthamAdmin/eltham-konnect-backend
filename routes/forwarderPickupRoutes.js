const express = require("express");
const Manifest = require("../models/Manifest");
const ForwarderPickup = require("../models/ForwarderPickup");

const router = express.Router({ mergeParams: true });
let indexReady;

const ensurePickupIndexes = () => {
  indexReady ||= ForwarderPickup.createIndexes().catch((error) => {
    indexReady = undefined;
    throw error;
  });
  return indexReady;
};

const validTracking = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value);

const jamaicaDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Jamaica",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

router.use(async (req, res, next) => {
  try {
    const manifest = await Manifest.findOne({
      manifestNumber: req.params.manifestNumber,
    })
      .select("manifestNumber status packages forwarderPickupDate")
      .lean();

    if (!manifest) {
      return res.status(404).json({ message: "Manifest not found." });
    }

    req.pickupManifest = manifest;
    return next();
  } catch (error) {
    return next(error);
  }
});

router.get("/", async (req, res, next) => {
  try {
    const manifest = req.pickupManifest;
    const expected = [...new Set(manifest.packages || [])];

    const pickups = await ForwarderPickup.find({
      $or: [
        { manifestNumber: manifest.manifestNumber },
        { collectedTrackingNumbers: { $in: expected } },
      ],
    })
      .select("manifestNumber pickupDate collectedTrackingNumbers extraTrackingNumbers")
      .sort({ pickupDate: -1, createdAt: -1 })
      .lean();

    const collected = new Set(
      pickups.flatMap((pickup) => pickup.collectedTrackingNumbers)
    );

    res.setHeader("Cache-Control", "private, no-store");

    return res.json({
      data: {
        remaining: expected.filter((tracking) => !collected.has(tracking)),
        pickups: pickups.filter(
          (pickup) => pickup.manifestNumber === manifest.manifestNumber
        ),
        legacyPickupDate: manifest.forwarderPickupDate || null,
      },
    });
  } catch (error) {
    return next(error);
  }
});

router.post("/", async (req, res, next) => {
  const manifest = req.pickupManifest;
  const { pickupDate, expectedCollected, extras } = req.body || {};

  const date =
    typeof pickupDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(pickupDate)
      ? new Date(`${pickupDate}T00:00:00Z`)
      : null;

  if (
    !date ||
    Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== pickupDate ||
    pickupDate > jamaicaDate.format(new Date())
  ) {
    return res.status(400).json({
      message: "Enter a valid pickup date that is today or earlier.",
    });
  }

  if (!["Arrived Jamaica", "Completed"].includes(manifest.status)) {
    return res.status(409).json({
      message: "Record shipment arrival before confirming pickup.",
    });
  }

  if (
    !Array.isArray(expectedCollected) ||
    !Array.isArray(extras) ||
    expectedCollected.length + extras.length > 2000 ||
    ![...expectedCollected, ...extras].every(validTracking)
  ) {
    return res.status(400).json({
      message: "Enter valid tracking numbers, up to 2,000 per pickup.",
    });
  }

  const expected = new Set(manifest.packages || []);
  const collected = [...new Set([...expectedCollected, ...extras])];

  if (
    !collected.length ||
    expectedCollected.some((tracking) => !expected.has(tracking)) ||
    extras.some((tracking) => expected.has(tracking))
  ) {
    return res.status(400).json({
      message: "Select collected manifest packages and enter only unexpected packages as extras.",
    });
  }

  try {
    await ensurePickupIndexes();

    const pickup = await ForwarderPickup.create({
      manifestNumber: manifest.manifestNumber,
      pickupDate,
      expectedTrackingNumbers: [...expected],
      collectedTrackingNumbers: collected,
      extraTrackingNumbers: [...new Set(extras)],
      recordedBy: String(req.user._id || req.user.userId || req.user.email),
    });

    return res.status(201).json({
      data: pickup,
      message: "Forwarder pickup confirmed.",
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        message: "At least one tracking number has already been collected. Reopen Confirm Pickup to refresh the list and check your extras.",
      });
    }

    return next(error);
  }
});

module.exports = router;