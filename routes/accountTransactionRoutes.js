const express = require("express");
const router = express.Router();

const {
  getTransactions,
  createTransaction,
  createTransfer,
  reverseTransaction,
} = require("../controllers/accountTransactionController");

const {
  protect,
  requireAdmin,
} = require("../middleware/authMiddleware");

router.get("/", protect, getTransactions);

router.post("/", protect, createTransaction);

router.post("/transfer", protect, createTransfer);

router.post(
  "/:transactionNumber/reverse",
  protect,
  requireAdmin,
  reverseTransaction
);

module.exports = router;