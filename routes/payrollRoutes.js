const express = require("express");

const {
  getPayroll,
  getMyPayroll,
  getPayrollRegister,
  getEmployeePayrollYtd,
  reassessPayrollCompliance,
  previewPayroll,
  previewPayrollBatch,
  createPayroll,
  createPayrollBatch,
  approvePayroll,
  payPayroll,
  cancelPayroll,
} = require("../controllers/payrollController");

const {
  getEmployeeAdvances,
  createEmployeeAdvance,
} = require("../controllers/employeeAdvanceController");

const {
  protect,
  requireAnyPermission,
  requireAdmin,
} = require("../middleware/authMiddleware");

const router = express.Router();
const { registerCash } = require("../controllers/payrollController");
router.get("/cash-register", protect, requireAdmin, registerCash);
router.post("/cash-register", protect, requireAdmin, registerCash);

router.get("/rule-coverage", protect, requireAdmin, async (req,res) => {
  try {
    const year = Number(new Intl.DateTimeFormat("en-US", {year:"numeric",timeZone:"America/Jamaica"}).format(new Date()));
    const rows = await require("../models/PayrollStatutoryRule").find({
      countryCode:"JM",status:"Active",
      effectiveFrom:{$lt:new Date(Date.UTC(year+2,0,1))},
      $or:[{effectiveTo:null},{effectiveTo:{$gte:new Date(Date.UTC(year,0,1))}}]
    }).select("effectiveFrom effectiveTo -_id").lean();
    const years = [year,year+1].map(y=>{
      let gaps=0, overlaps=0, firstGap="", firstOverlap="";
      for(let t=Date.UTC(y,0,1,12);t<Date.UTC(y+1,0,1);t+=86400000){
        const count=rows.filter(r=>r.effectiveFrom<=t && (r.effectiveTo==null || r.effectiveTo>=t)).length;
        const date=new Date(t).toISOString().slice(0,10);
        if(count===0){gaps++;firstGap ||= date;}
        if(count>1){overlaps++;firstOverlap ||= date;}
      }
      return {year:y,gaps,overlaps,firstGap,firstOverlap};
    });
    res.set("Cache-Control","no-store").json({years});
  } catch {
    res.status(503).json({message:"Payroll coverage unavailable."});
  }
});

const {
  verifyLink,
} = require("../services/payrollEmployerLinkService");

router.post("/employer-links/verify", protect, requireAdmin, async (req, res) => {
  try {
    const {
      recordType, recordNumber, entityCode, evidenceReference,
    } = req.body || {};

    const link = await verifyLink({
      recordType, recordNumber, entityCode, evidenceReference, user: req.user,
    });

    return res.json({
      success: true,
      message: "Payroll ownership verified.",
      data: {
        recordType: link.recordType,
        recordNumber: link.recordNumber,
        entityCode: link.entityCode,
        verifiedAt: link.verifiedAt,
      },
    });
  } catch (error) {
    const status = error.statusCode || 500;
    if (status === 500) console.error("Payroll ownership verification:", error);
    return res.status(status).json({
      success: false,
      message: status === 500 ? "Could not verify payroll ownership." : error.message,
    });
  }
});

// Staff permitted to view the payroll register and payroll reports.
const canViewPayroll = requireAnyPermission([
  "payroll",
  "payrollManage",
  "payrollApprove",
  "finance",
]);

// Creating payroll, creating batches and issuing employee advances
// require explicit payroll preparation authority.
const canManagePayroll = requireAnyPermission([
  "payrollManage",
]);

// Approval, payment, cancellation and compliance reassessment
// remain restricted to the existing payroll approval permission.
const canApprovePayroll = requireAnyPermission([
  "payrollApprove",
]);

// The controller separately checks the signed-in user's HR employee link.
// This permission alone does not grant access to the staff payroll register.
const canViewOwnPayslips = requireAnyPermission([
  "hrSelfService",
  "payslipSelfService",
  "payroll",
  "payrollManage",
  "payrollApprove",
  "finance",
]);

router.get(
  "/advances",
  protect,
  canViewPayroll,
  getEmployeeAdvances
);

router.post(
  "/advances",
  protect,
  canManagePayroll,
  createEmployeeAdvance
);

router.post(
  "/preview",
  protect,
  canManagePayroll,
  previewPayroll
);

router.post(
  "/batch/preview",
  protect,
  canManagePayroll,
  previewPayrollBatch
);

router.get(
  "/reports/register",
  protect,
  canViewPayroll,
  getPayrollRegister
);

router.get(
  "/reports/ytd/:employeeId",
  protect,
  canViewPayroll,
  getEmployeePayrollYtd
);

router.get("/", protect, canViewPayroll, getPayroll);

router.get(
  "/my-records",
  protect,
  canViewOwnPayslips,
  getMyPayroll
);

router.post(
  "/:payrollNumber/reassess-compliance",
  protect,
  canApprovePayroll,
  reassessPayrollCompliance
);

router.post(
  "/batch",
  protect,
  canManagePayroll,
  createPayrollBatch
);

router.post(
  "/:payrollNumber/approve",
  protect,
  canApprovePayroll,
  approvePayroll
);

router.post(
  "/:payrollNumber/pay",
  protect,
  canApprovePayroll,
  payPayroll
);

router.post(
  "/:payrollNumber/cancel",
  protect,
  canApprovePayroll,
  cancelPayroll
);

router.post("/", protect, canManagePayroll, createPayroll);

module.exports = router;