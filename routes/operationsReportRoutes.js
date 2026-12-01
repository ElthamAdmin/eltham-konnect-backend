const express = require("express");
const Manifest = require("../models/Manifest");
const ForwarderPickup = require("../models/ForwarderPickup");
const Package = require("../models/Package");
const FreightInvoice = require("../models/FreightInvoice");
const Invoice = require("../models/Invoice");
const { protect, requirePermission } = require("../middleware/authMiddleware");

const router = express.Router();
const dayMs = 24 * 60 * 60 * 1000;

function jamaicaMidnight(value) {
  if (typeof value !== "string" || !/^20\d{2}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }

  const date = new Date(`${value}T05:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    return null;
  }

  return date;
}

router.get("/", protect, requirePermission("operationsReports"), async (req, res) => {
  const { start, end } = req.query;
  const from = jamaicaMidnight(start);
  const through = jamaicaMidnight(end);

  if (!from || !through || through < from || through - from > 6 * dayMs) {
    return res.status(400).json({
      success: false,
      message: "Select a valid reporting period of one to seven days.",
    });
  }

  const dateWindow = {
    $gte: from,
    $lt: new Date(through.getTime() + dayMs),
  };

  try {
        const confirmedPickups = await ForwarderPickup.find({
      pickupDate: { $gte: start, $lte: end },
    })
      .sort({ pickupDate: 1, _id: 1 })
      .lean();

    const confirmedManifestNumbers = [
      ...new Set(confirmedPickups.map((pickup) => pickup.manifestNumber)),
    ];

    const manifests = await Manifest.find({
      $or: [
        { forwarderPickupDate: { $gte: start, $lte: end } },
        { manifestNumber: { $in: confirmedManifestNumbers } },
      ],
    })
      .select("manifestNumber manifestCode externalManifestId packages forwarderPickupDate -_id")
      .lean();

    const manifestNumbers = [
      ...new Set([
        ...manifests.map((manifest) => manifest.manifestNumber),
        ...confirmedManifestNumbers,
      ]),
    ];

    const expectedTrackingNumbers = [
      ...new Set(confirmedPickups.flatMap((pickup) => pickup.expectedTrackingNumbers || [])),
    ];

    const [pickupCounts, collectedThroughEnd] = await Promise.all([
      ForwarderPickup.aggregate([
        { $match: { manifestNumber: { $in: manifestNumbers } } },
        { $group: { _id: "$manifestNumber", count: { $sum: 1 } } },
      ]),
      ForwarderPickup.distinct("collectedTrackingNumbers", {
        pickupDate: { $lte: end },
        collectedTrackingNumbers: { $in: expectedTrackingNumbers },
      }),
    ]);

    const countsByManifest = new Map(
      pickupCounts.map(({ _id, count }) => [_id, count])
    );
    const collectedByCutoff = new Set(collectedThroughEnd);
    const manifestByNumber = new Map(
      manifests.map((manifest) => [manifest.manifestNumber, manifest])
    );

    const pickupRows = confirmedPickups.map((pickup) => {
      const manifest = manifestByNumber.get(pickup.manifestNumber);
      const expected = [...new Set(pickup.expectedTrackingNumbers || [])];
      const missingTrackingNumbers = expected.filter(
        (tracking) => !collectedByCutoff.has(tracking)
      );

      return {
        id: String(pickup._id),
        source: "Confirmed",
        pickupDate: pickup.pickupDate,
        manifestNumber: pickup.manifestNumber,
        forwarderReference: manifest?.manifestCode || manifest?.externalManifestId || "",
        expectedCount: expected.length,
        collectedTrackingNumbers: pickup.collectedTrackingNumbers || [],
        extraTrackingNumbers: pickup.extraTrackingNumbers || [],
        missingTrackingNumbers,
        freightNeedsAllocation:
          countsByManifest.get(pickup.manifestNumber) > 1 ||
          missingTrackingNumbers.length > 0,
      };
    });

    for (const manifest of manifests) {
      const date = manifest.forwarderPickupDate;

      if (countsByManifest.has(manifest.manifestNumber) || !date || date < start || date > end) {
        continue;
      }

      const expected = [...new Set(manifest.packages || [])];

      pickupRows.push({
                id: "legacy-" + manifest.manifestNumber,
        source: "Legacy estimate",
        pickupDate: date,
        manifestNumber: manifest.manifestNumber,
        forwarderReference: manifest.manifestCode || manifest.externalManifestId || "",
        expectedCount: expected.length,
        collectedTrackingNumbers: expected,
        extraTrackingNumbers: [],
        missingTrackingNumbers: null,
        freightNeedsAllocation: false,
      });
    }

    pickupRows.sort((left, right) => left.pickupDate.localeCompare(right.pickupDate));

    const trackingNumbers = [
      ...new Set(pickupRows.flatMap((pickup) => [
        ...pickup.collectedTrackingNumbers,
        ...(pickup.missingTrackingNumbers || []),
      ])),
    ];

    const [packages, freightInvoices, customerInvoices] = await Promise.all([
      Package.find({
        $or: [
          { dateReceived: dateWindow },
          { trackingNumber: { $in: trackingNumbers } },
        ],
      })
        .select("trackingNumber customerName dateReceived -_id")
        .lean(),

      FreightInvoice.find({ manifestNumber: { $in: manifestNumbers } })
        .select("manifestNumber vendorName supplierInvoiceNumber baseCurrencyAmount")
        .lean(),

      Invoice.find({
        $or: [
          { firstSentAt: dateWindow },
          { "paymentHistory.paymentDate": dateWindow },
        ],
      })
        .select(
          "firstSentAt sentInvoiceTotal finalTotal status amountPaid balanceDue customerEkonId " +
          "paymentHistory.paymentDate paymentHistory.amount paymentHistory.paymentMethod -_id"
        )
        .lean(),
    ]);

    res.setHeader("Cache-Control", "private, no-store");
    return res.json({
      success: true,
            data: { pickupRows, packages, freightInvoices, customerInvoices },
    });
  } catch (error) {
    console.error("Could not load operations report:", error);
    return res.status(500).json({
      success: false,
      message: "Could not load the operations report.",
    });
  }
});

module.exports = router;