const express = require("express");
const router = express.Router();

const { protect, requirePermission } = require("../middleware/authMiddleware");

const {
  saveTracking,
  saveStatement,
  getDebtManagerData,
  createDebtAccount,
  updateDebtAccount,
  recordDebtPayment,
} = require("../controllers/debtManagerController");

const ownerHandlers=require("../controllers/debtManagerController");
router.get("/owner-plan",protect,requirePermission("finance"),ownerHandlers.loadPrivate);
router.put("/owner-plan",protect,requirePermission("finance"),ownerHandlers.savePrivate);
router.post("/owner-plan/paid",protect,requirePermission("finance"),ownerHandlers.postEdge);
router.get("/", protect, requirePermission("finance"), getDebtManagerData);
router.post("/", protect, requirePermission("finance"), createDebtAccount);
router.put("/:debtNumber", protect, requirePermission("finance"), updateDebtAccount);
router.post("/:debtNumber/payments", protect, requirePermission("finance"), recordDebtPayment);

router.post("/:debtNumber/statements", protect, requirePermission("finance"), saveStatement);
router.post("/balance-reviews",protect,requirePermission("finance"),saveTracking);
module.exports = router;