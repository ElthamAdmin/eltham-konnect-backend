const express = require("express");

const {
  protect,
  requireAnyPermission,
} = require("../middleware/authMiddleware");

const {
  getPlan27,savePlan27,
  getBudgets,
  createBudget,
  updateBudget,
} = require("../controllers/budgetController");

const router = express.Router();

router.use(
  protect,
  requireAnyPermission(["finance"])
);

router.get("/forecast/2027/:code",getPlan27);
router.put("/forecast/2027/:code",savePlan27);
router.get("/", getBudgets);
router.post("/", createBudget);
router.patch("/:budgetNumber", updateBudget);

module.exports = router;