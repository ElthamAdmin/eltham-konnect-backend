const express = require("express");
const router = express.Router();
const {
  protect,
  requirePermission,
} = require("../middleware/authMiddleware");

router.use(protect, requirePermission("manifests"));

const {
  createManifest,
  addPackageToManifest,
  removePackageFromManifest,
  deleteManifest,
  updateManifest,
  departManifest,
  arriveManifest,
  recordForwarderPickup,
  getManifests,
} = require("../controllers/manifestController");

router.get("/", getManifests);
router.use("/:manifestNumber/forwarder-pickups", require("./forwarderPickupRoutes"));

router.post("/", createManifest);
router.post("/:manifestNumber/add-package", addPackageToManifest);
router.post("/:manifestNumber/remove-package", removePackageFromManifest);

router.put("/:manifestNumber", updateManifest);
router.put("/:manifestNumber/depart", departManifest);
router.put("/:manifestNumber/arrive", arriveManifest);
router.put("/:manifestNumber/forwarder-pickup", recordForwarderPickup);

router.delete("/:manifestNumber", deleteManifest);

module.exports = router;