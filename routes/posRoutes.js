const express = require("express");
const router = express.Router();

const { protect, requirePermission } = require("../middleware/authMiddleware");

const {
  getOpenDrawer,
  openDrawer,
  recordDrawerSale,
  findInvoiceForPOS,
  cashOutInvoice,
    confirmPaidInvoicePickup,
  applyPOSDiscount,
  closeDrawer,
  getDrawerHistory,
  getPOSTransactions,
  getPOSAnalytics,
createShiftHandover,
createPOSActionLog,
getReceiptData,
} = require("../controllers/posController");

router.get("/drawer/open", protect, requirePermission("pos"), getOpenDrawer);
router.post("/drawer/open", protect, requirePermission("pos"), openDrawer);
router.post("/drawer/sale", protect, requirePermission("pos"), recordDrawerSale);
router.put("/drawer/close", protect, requirePermission("pos"), closeDrawer);
router.get("/drawer/history", protect, requirePermission("pos"), getDrawerHistory);

router.get("/invoice/:invoiceNumber", protect, requirePermission("pos"), findInvoiceForPOS);
router.post(
  "/discount",
  protect,
  requirePermission(
    "pos_discount"
  ),
  applyPOSDiscount
);
router.post("/cashout", protect, requirePermission("pos"), cashOutInvoice);
router.post(
  "/pickup",
  protect,
  requirePermission("pos"),
  confirmPaidInvoicePickup
);
router.get("/transactions", protect, requirePermission("pos"), getPOSTransactions);

router.get("/analytics", protect, requirePermission("pos_shift_reports"), getPOSAnalytics);
router.post("/shift-handover", protect, requirePermission("pos_shift_reports"), createShiftHandover);
router.post("/action-log", protect, requirePermission("pos_manager_override"), createPOSActionLog);
router.get("/receipt/:transactionNumber", protect, requirePermission("pos_receipts"), getReceiptData);

router.get("/rewards-review", protect, require("../middleware/authMiddleware").requireAdmin, require("../services/rewardsReview"));

router.post("/manager-action", protect, requirePermission("pos"), requirePermission("pos_manager_override"), require("../controllers/posController").postManagerAction);
router.use("/accounting-routine", require("../services/accountingRoutine"));
module.exports = router;