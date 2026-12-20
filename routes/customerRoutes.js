const express = require("express");
const router = express.Router();

const {
  getCustomers,
  createCustomer,
  updateCustomer,
  resetCustomerPassword,
  getPointsHistory,
  expireInactivePoints,
  deleteCustomer,
} = require("../controllers/customerController");

router.get("/", getCustomers);
router.post("/", createCustomer);
router.put("/:ekonId", updateCustomer);
router.put("/:ekonId/reset-password", resetCustomerPassword);
const pointsAccess = require("../middleware/authMiddleware");
router.get("/points-history", pointsAccess.protect, pointsAccess.requirePermission("pointsHistory"), getPointsHistory);
router.post("/expire-inactive-points", expireInactivePoints);
router.delete("/:ekonId", deleteCustomer);

module.exports = router;