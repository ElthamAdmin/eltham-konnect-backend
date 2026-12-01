const express = require("express");
const Manifest = require("../models/Manifest");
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
    const manifests = await Manifest.find({
      forwarderPickupDate: { $gte: start, $lte: end },
    })
      .select("manifestNumber manifestCode externalManifestId packages forwarderPickupDate -_id")
      .lean();

    const manifestNumbers = manifests.map((manifest) => manifest.manifestNumber);
    const trackingNumbers = [...new Set(manifests.flatMap((manifest) => manifest.packages || []))];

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
      data: { manifests, packages, freightInvoices, customerInvoices },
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