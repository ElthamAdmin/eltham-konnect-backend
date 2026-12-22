function parsePayrollBonuses(rows = []) {
  const allowed = ["Christmas", "Performance", "Attendance", "Punctuality", "Customer service", "Productivity", "Sales target", "Team achievement", "Long service", "Other"];
  const seen = new Set();
  let cents = 0;
  if (!Array.isArray(rows) || rows.length > allowed.length) throw new Error("Invalid bonus list.");
  const bonusLines = rows.map(row => {
    const {category, amount, reason} = row || {};
    if (!allowed.includes(category) || seen.has(category)) throw new Error("Select each bonus category only once.");
    seen.add(category);
    if (typeof reason !== "string" || !reason.trim() || reason.length > 180) throw new Error("Enter a short reason or evidence reference for each bonus.");
    if (!["number","string"].includes(typeof amount) || !/^[0-9]{1,9}([.][0-9]{1,2})?$/.test(String(amount)) || Number(amount)<=0) throw new Error("Enter a positive JMD bonus with up to two decimal places.");
    const value = Math.round(Number(amount)*100);
    cents += value;
    return {category, amount:value/100, reason:reason.trim()};
  });
  return {bonusLines, bonusTotal:cents/100};
}

const mongoose = require("mongoose");

const Payroll = require("../models/Payroll");

const AttendancePeriod = require(
  "../models/AttendancePeriod"
);

const HREmployee = require(
  "../models/HREmployee"
);
const EmployeeCompensation = require("../models/EmployeeCompensation");
const FinancialAccount = require("../models/FinancialAccount");
const AccountTransaction = require("../models/AccountTransaction");
const { writeAuditLog } = require("../utils/auditLogger");
const { postPayrollPayment } = require("../services/accountingService");
const {
  calculateJamaicanPayroll, resolveHeart,
  normalizePayrollDate,
  roundMoney,
} = require("../services/payrollCalculationService");

const {
  buildEmployeeAdvanceRecoveryPlan,
  applyEmployeeAdvanceRecoveries,
} = require("../services/employeeAdvanceService");

const {
  resolvePayrollMinimumWageAssessment,
} = require("../services/payrollMinimumWageService");

const {
  resolvePayrollLeaveAssessment,
  confirmPayrollLeaveEffects,
  reversePayrollLeaveEffects,
} = require(
  "../services/payrollLeaveService"
);

const {
  getScheduledMonthlyPayDate,
} = require("../utils/payrollSchedule");

const { assertOwner } = require("../services/payrollEmployerLinkService");

const getUserName = (user) =>
  user?.fullName || user?.name || user?.email || "System User";

const escapeRegularExpression = (value = "") =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const STATUTORY_TREATMENTS = [
  "Standard",
  "Employer-Assisted Net Pay",
  "Documented Exemption",
];

const COMPENSATION_TYPES = [
  "Salary",
  "Wage",
  "Stipend",
  "Allowance",
  "Other",
];

/*
 * H2 controlled compensation resolver.
 *
 * Employee payroll must use an Active, effective-dated Base Pay
 * compensation record. Legacy HREmployee.payRate is not used.
 *
 * Payroll without an employeeId remains available for controlled
 * manual or legacy processing.
 */
const resolvePayrollCompensation = async ({
  employeeId = "",
  calculationDate,
  requestedGrossPay = 0,
  requestedPayFrequency = "Monthly",
  requestedCompensationType = "Salary",
}) => {
  const normalizedEmployeeId = String(
    employeeId || ""
  ).trim();

  const resolvedAsOf =
    formatDateForComparison(calculationDate);

  if (!resolvedAsOf) {
    throw new Error(
      "A valid payroll calculation date is required."
    );
  }

  /*
   * Payroll not linked to an HR employee remains manual.
   * This preserves existing non-employee and legacy workflows.
   */
  if (!normalizedEmployeeId) {
    const manualGrossPay = roundMoney(
      requestedGrossPay
    );

    if (manualGrossPay <= 0) {
      throw new Error(
        "A valid gross pay amount is required for manual payroll."
      );
    }

    return {
      grossPay: manualGrossPay,
      payFrequency:
        requestedPayFrequency || "Monthly",
      compensationType:
        COMPENSATION_TYPES.includes(
          requestedCompensationType
        )
          ? requestedCompensationType
          : "Salary",
      compensationSource: "Manual",
      compensationRecord: null,
      compensationSnapshot: {
        compensationRecordId: null,
        compensationNumber: "",
        compensationCategory: "",
        compensationComponentCode: "",
        compensationComponentName: "",
        compensationAmount: manualGrossPay,
        compensationCurrency: "JMD",
        compensationRateUnit: "",
        compensationEffectiveFrom: null,
        compensationEffectiveTo: null,
        compensationResolvedAsOf:
          new Date(
            `${resolvedAsOf}T12:00:00.000Z`
          ),
      },
    };
  }

  const compensationRecord =
    await EmployeeCompensation.findOne({
      employeeId: normalizedEmployeeId,
      status: "Active",
      compensationCategory: "Base Pay",
      componentCode: "BASE_PAY",
      effectiveFrom: {
        $lte: resolvedAsOf,
      },
      $or: [
        {
          effectiveTo: "",
        },
        {
          effectiveTo: null,
        },
        {
          effectiveTo: {
            $exists: false,
          },
        },
        {
          effectiveTo: {
            $gte: resolvedAsOf,
          },
        },
      ],
    }).sort({
      effectiveFrom: -1,
      createdAt: -1,
    });

  if (!compensationRecord) {
    throw new Error(
      `No Active Base Pay compensation record is effective for ` +
        `${normalizedEmployeeId} on ${resolvedAsOf}.`
    );
  }

  const controlledGrossPay = roundMoney(
    compensationRecord.amount
  );

  if (controlledGrossPay <= 0) {
    throw new Error(
      `Compensation ${compensationRecord.compensationNumber} ` +
        "does not contain a valid payable amount."
    );
  }

  const controlledPayFrequency = String(
    compensationRecord.payFrequency || ""
  ).trim();

  const controlledRateUnit = String(
    compensationRecord.rateUnit || ""
  ).trim();

  if (!controlledPayFrequency) {
    throw new Error(
      `Compensation ${compensationRecord.compensationNumber} ` +
        "does not contain a pay frequency."
    );
  }

  /*
   * H3 attendance will provide conversions for hourly, daily,
   * weekly and other rate-unit combinations. Until then, H2
   * permits direct payroll only where the rate unit and payroll
   * frequency agree.
   */
  if (
    controlledRateUnit &&
    controlledRateUnit !==
      controlledPayFrequency
  ) {
    throw new Error(
      `Compensation ${compensationRecord.compensationNumber} uses ` +
        `${controlledRateUnit} rates with ${controlledPayFrequency} payroll. ` +
        "Attendance-based conversion must be configured before payroll."
    );
  }

  const controlledCompensationType =
    COMPENSATION_TYPES.includes(
      compensationRecord.compensationType
    )
      ? compensationRecord.compensationType
      : "Other";

  return {
    grossPay: controlledGrossPay,
    payFrequency:
      controlledPayFrequency,
    compensationType:
      controlledCompensationType,
    compensationSource:
      "Compensation History",
    compensationRecord,
    compensationSnapshot: {
      compensationRecordId:
        compensationRecord._id,
      compensationNumber:
        compensationRecord.compensationNumber,
      compensationCategory:
        compensationRecord.compensationCategory,
      compensationComponentCode:
        compensationRecord.componentCode,
      compensationComponentName:
        compensationRecord.componentName,
      compensationAmount:
        controlledGrossPay,
      compensationCurrency:
        compensationRecord.currency || "JMD",
      compensationRateUnit:
        controlledRateUnit,
      compensationEffectiveFrom:
        compensationRecord.effectiveFrom
          ? new Date(
              `${compensationRecord.effectiveFrom}T12:00:00.000Z`
            )
          : null,
      compensationEffectiveTo:
        compensationRecord.effectiveTo
          ? new Date(
              `${compensationRecord.effectiveTo}T12:00:00.000Z`
            )
          : null,
      compensationResolvedAsOf:
        new Date(
          `${resolvedAsOf}T12:00:00.000Z`
        ),
    },
  };
};

const normalizeBoolean = (value, fallback = false) => {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  return value === true || value === "true";
};

const getJamaicaToday = () => {
  const parts = new Intl.DateTimeFormat(
    "en-CA",
    {
      timeZone: "America/Jamaica",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }
  ).formatToParts(new Date());

  const values = {};

  for (const part of parts) {
    if (part.type !== "literal") {
      values[part.type] = part.value;
    }
  }

    return `${values.year}-${values.month}-${values.day}`;
};

const formatDateForComparison = (value) => {
  if (!value) return "";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "";
  }

  return date.toISOString().slice(0, 10);
};

const calculateEmployerAssistedPayroll = async ({
  baseGrossPay,
  targetNetPay,
  pensionEmployee,
  payPeriod,
  payDate,
  payFrequency,
  priorYtdNisInsurablePay = 0,
}) => {
  const calculatePayroll = (
    calculationInput
  ) =>
    calculateJamaicanPayroll({
      ...calculationInput,
      priorYtdNisInsurablePay,
    });
  const safeBaseGrossPay =
    roundMoney(baseGrossPay);

  const safeTargetNetPay = roundMoney(
    Number(targetNetPay || 0) > 0
      ? targetNetPay
      : safeBaseGrossPay
  );

  let lowerGrossPay = Math.max(
    safeBaseGrossPay,
    safeTargetNetPay
  );

  let upperGrossPay = lowerGrossPay;

  let upperCalculation =
    await calculatePayroll({
      grossPay: upperGrossPay,
      pensionEmployee,
      payPeriod,
      payDate,
      payFrequency,
    });

  let expansionAttempts = 0;

  while (
    roundMoney(upperCalculation.netPay) <
      safeTargetNetPay &&
    expansionAttempts < 25
  ) {
    upperGrossPay = roundMoney(
      upperGrossPay * 1.25 + 1
    );

    upperCalculation =
      await calculatePayroll({
        grossPay: upperGrossPay,
        pensionEmployee,
        payPeriod,
        payDate,
        payFrequency,
      });

    expansionAttempts += 1;
  }

  if (
    roundMoney(upperCalculation.netPay) <
    safeTargetNetPay
  ) {
    throw new Error(
      "Could not calculate the employer-assisted gross pay."
    );
  }

  for (let attempt = 0; attempt < 60; attempt += 1) {
    const midpoint = roundMoney(
      (lowerGrossPay + upperGrossPay) / 2
    );

    const midpointCalculation =
      await calculatePayroll({
        grossPay: midpoint,
        pensionEmployee,
        payPeriod,
        payDate,
        payFrequency,
      });

    if (
      roundMoney(midpointCalculation.netPay) >=
      safeTargetNetPay
    ) {
      upperGrossPay = midpoint;
      upperCalculation = midpointCalculation;
    } else {
      lowerGrossPay = roundMoney(midpoint + 0.01);
    }

    if (
      roundMoney(
        upperGrossPay - lowerGrossPay
      ) <= 0.01
    ) {
      break;
    }
  }

  let finalGrossPay = upperGrossPay;

  let finalCalculation =
    await calculatePayroll({
      grossPay: finalGrossPay,
      pensionEmployee,
      payPeriod,
      payDate,
      payFrequency,
    });

  while (
    roundMoney(finalCalculation.netPay) <
    safeTargetNetPay
  ) {
    finalGrossPay = roundMoney(
      finalGrossPay + 0.01
    );

    finalCalculation =
      await calculatePayroll({
        grossPay: finalGrossPay,
        pensionEmployee,
        payPeriod,
        payDate,
        payFrequency,
      });
  }

  const employerSupportAllowance =
    roundMoney(
      finalGrossPay - safeBaseGrossPay
    );

  if (
    employerSupportAllowance <= 0 &&
    roundMoney(finalCalculation.netPay) <
      safeTargetNetPay
  ) {
    throw new Error(
      "Employer-assisted payroll did not preserve the requested take-home amount."
    );
  }

  return {
    calculation: finalCalculation,
    targetNetPay: safeTargetNetPay,
    employerSupportAllowance,
  };
};

const applyDocumentedExemption = (calculation) => {
  const exemptCalculation = {
    ...calculation,
    nisEmployee: 0,
    nhtEmployee: 0,
    educationTax: 0,
    incomeTax: 0,
    pensionEmployee: 0,
    totalEmployeeDeductions: 0,
    totalDeductions: 0,
    nisEmployer: 0,
    nhtEmployer: 0,
    educationTaxEmployer: 0,
    heartEmployer: 0,
    totalEmployerContributions: 0,
  };

  exemptCalculation.netPay = roundMoney(
    exemptCalculation.grossPay
  );

  exemptCalculation.totalPayrollCost = roundMoney(
    exemptCalculation.grossPay
  );

  return exemptCalculation;
};

const validateStatutorySelection = ({
  statutoryTreatment,
  compensationType,
  statutoryExemption,
  user,
}) => {
  if (!STATUTORY_TREATMENTS.includes(statutoryTreatment)) {
    throw new Error("Invalid statutory treatment selected.");
  }

  if (!COMPENSATION_TYPES.includes(compensationType)) {
    throw new Error("Invalid compensation type selected.");
  }

  if (statutoryTreatment !== "Documented Exemption") {
    return;
  }

  if (user?.role !== "Admin") {
    throw new Error(
      "Only an administrator can authorize a documented statutory exemption."
    );
  }

  const reason = String(
    statutoryExemption?.reason || ""
  ).trim();

  const legalBasis = String(
    statutoryExemption?.legalBasis || ""
  ).trim();

  const supportingReference = String(
    statutoryExemption?.supportingReference || ""
  ).trim();

  if (!reason || !legalBasis || !supportingReference) {
    throw new Error(
      "A documented exemption requires a reason, legal basis, and supporting reference."
    );
  }
};

const getPriorYtdNisContext = async ({
  employeeId,
  payDate,
}) => {
  const normalizedEmployeeId =
    String(
      employeeId || ""
    ).trim();

  if (!normalizedEmployeeId) {
    return {
      priorYtdNisInsurablePay: 0,
      includedPayrollNumbers: [],
    };
  }

  const calculationDate =
    normalizePayrollDate(payDate);

  const year =
    calculationDate.getUTCFullYear();

  const yearStart = new Date(
    Date.UTC(year, 0, 1)
  );

  const priorPayrolls =
    await Payroll.find({
      employeeId:
        normalizedEmployeeId,
      status: {
        $in: [
          "Approved",
          "Paid",
        ],
      },
      payDate: {
        $gte: yearStart,
        $lt: calculationDate,
      },
      statutoryRuleCode: {
        $ne: "",
      },
    })
      .select(
        "payrollNumber nisInsurablePay"
      )
      .lean();

  const priorYtdNisInsurablePay =
    priorPayrolls.reduce(
      (total, payroll) =>
        roundMoney(
          total +
            Number(
              payroll.nisInsurablePay ||
                0
            )
        ),
      0
    );

  return {
    priorYtdNisInsurablePay,
    includedPayrollNumbers:
      priorPayrolls
        .map(
          (payroll) =>
            payroll.payrollNumber
        )
        .filter(Boolean),
  };
};

const buildPayrollReportFilter = async (query = {}) => {
  const filter = {};

  if (query.employeeId) {
    filter.employeeId = String(
      query.employeeId
    ).trim();
  }

  if (query.status) {
    filter.status = String(query.status).trim();
  } else {
    filter.status = {
      $nin: ["Cancelled", "Reversed"],
    };
  }

  if (query.payPeriod) {
    filter.payPeriod = String(
      query.payPeriod
    ).trim();
  } else if (
    query.periodFrom ||
    query.periodTo
  ) {
    filter.payPeriod = {};

    if (query.periodFrom) {
      filter.payPeriod.$gte = String(
        query.periodFrom
      ).trim();
    }

    if (query.periodTo) {
      filter.payPeriod.$lte = String(
        query.periodTo
      ).trim();
    }
  }

  if (query.compensationType) {
    filter.compensationType = String(
      query.compensationType
    ).trim();
  }

  if (query.statutoryTreatment) {
    filter.statutoryTreatment = String(
      query.statutoryTreatment
    ).trim();
  }

  if (query.legacy === "true") {
    filter.statutoryRuleCode = {
      $in: ["", null],
    };
  }

  if (query.legacy === "false") {
    filter.statutoryRuleCode = {
      $nin: ["", null],
    };
  }

  if (query.search) {
    const safeSearch = String(query.search)
      .trim()
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    filter.$or = [
      {
        employeeName: {
          $regex: safeSearch,
          $options: "i",
        },
      },
      {
        employeeId: {
          $regex: safeSearch,
          $options: "i",
        },
      },
      {
        payrollNumber: {
          $regex: safeSearch,
          $options: "i",
        },
      },
    ];
  }

  if (query.branch) {
    const employees = await HREmployee.find({
      branch: String(query.branch).trim(),
    })
      .select("employeeId")
      .lean();

    const branchEmployeeIds = employees.map(
      (employee) => employee.employeeId
    );

    if (
      filter.employeeId &&
      !branchEmployeeIds.includes(
        filter.employeeId
      )
    ) {
      filter.employeeId = {
        $in: [],
      };
    } else if (!filter.employeeId) {
      filter.employeeId = {
        $in: branchEmployeeIds,
      };
    }
  }

  return filter;
};

const buildPayrollTotals = (records = []) =>
  records.reduce(
    (totals, payroll) => {
      const status =
        payroll.status || "Pending";

      totals.recordCount += 1;

      totals.statusCounts[status] =
        Number(
          totals.statusCounts[status] || 0
        ) + 1;

      totals.grossPay = roundMoney(
        totals.grossPay +
          Number(payroll.grossPay || 0)
      );

      totals.employerSupportAllowance =
        roundMoney(
          totals.employerSupportAllowance +
            Number(
              payroll.employerSupportAllowance ||
                0
            )
        );

      totals.nisEmployee = roundMoney(
        totals.nisEmployee +
          Number(payroll.nisEmployee || 0)
      );

      totals.nhtEmployee = roundMoney(
        totals.nhtEmployee +
          Number(payroll.nhtEmployee || 0)
      );

      totals.educationTaxEmployee =
        roundMoney(
          totals.educationTaxEmployee +
            Number(payroll.educationTax || 0)
        );

      totals.paye = roundMoney(
        totals.paye +
          Number(payroll.incomeTax || 0)
      );

      totals.pensionEmployee = roundMoney(
        totals.pensionEmployee +
          Number(
            payroll.pensionEmployee || 0
          )
      );

      totals.totalEmployeeDeductions =
        roundMoney(
          totals.totalEmployeeDeductions +
            Number(
              payroll.totalDeductions ??
                payroll.deductions ??
                0
            )
        );

      totals.netPayBeforeAdvance =
        roundMoney(
          totals.netPayBeforeAdvance +
            Number(
              payroll.netPayBeforeAdvance ??
                payroll.netPay ??
                0
            )
        );

      totals.advanceRecovery = roundMoney(
        totals.advanceRecovery +
          Number(payroll.advanceRecovery || 0)
      );

      totals.netPay = roundMoney(
        totals.netPay +
          Number(payroll.netPay || 0)
      );

      totals.nisEmployer = roundMoney(
        totals.nisEmployer +
          Number(payroll.nisEmployer || 0)
      );

      totals.nhtEmployer = roundMoney(
        totals.nhtEmployer +
          Number(payroll.nhtEmployer || 0)
      );

      totals.educationTaxEmployer =
        roundMoney(
          totals.educationTaxEmployer +
            Number(
              payroll.educationTaxEmployer ||
                0
            )
        );

      totals.heartEmployer = roundMoney(
        totals.heartEmployer +
          Number(payroll.heartEmployer || 0)
      );

      totals.totalEmployerContributions =
        roundMoney(
          totals.totalEmployerContributions +
            Number(
              payroll.totalEmployerContributions ||
                0
            )
        );

            const recordedPayrollCost = Number(
        payroll.totalPayrollCost || 0
      );

      const payrollCost =
        recordedPayrollCost > 0
          ? recordedPayrollCost
          : roundMoney(
              Number(payroll.grossPay || 0) +
                Number(
                  payroll.totalEmployerContributions ||
                    0
                )
            );

      totals.totalPayrollCost = roundMoney(
        totals.totalPayrollCost +
          payrollCost
      );

      if (!payroll.statutoryRuleCode) {
        totals.legacyRecordCount += 1;
      }

      return totals;
    },
    {
      recordCount: 0,
      legacyRecordCount: 0,
      statusCounts: {},
      grossPay: 0,
      employerSupportAllowance: 0,
      nisEmployee: 0,
      nhtEmployee: 0,
      educationTaxEmployee: 0,
      paye: 0,
      pensionEmployee: 0,
      totalEmployeeDeductions: 0,
      netPayBeforeAdvance: 0,
      advanceRecovery: 0,
      netPay: 0,
      nisEmployer: 0,
      nhtEmployer: 0,
      educationTaxEmployer: 0,
      heartEmployer: 0,
      totalEmployerContributions: 0,
      totalPayrollCost: 0,
    }
  );

const addGovernmentLiabilities = (
  totals = {}
) => ({
  ...totals,

  governmentLiabilities: {
    nis: roundMoney(
      Number(totals.nisEmployee || 0) +
        Number(totals.nisEmployer || 0)
    ),

    nht: roundMoney(
      Number(totals.nhtEmployee || 0) +
        Number(totals.nhtEmployer || 0)
    ),

    educationTax: roundMoney(
      Number(
        totals.educationTaxEmployee || 0
      ) +
        Number(
          totals.educationTaxEmployer || 0
        )
    ),

    paye: roundMoney(
      totals.paye || 0
    ),

    heart: roundMoney(
      totals.heartEmployer || 0
    ),

    pension: roundMoney(
      totals.pensionEmployee || 0
    ),

    total: roundMoney(
      Number(totals.nisEmployee || 0) +
        Number(totals.nisEmployer || 0) +
        Number(totals.nhtEmployee || 0) +
        Number(totals.nhtEmployer || 0) +
        Number(
          totals.educationTaxEmployee || 0
        ) +
        Number(
          totals.educationTaxEmployer || 0
        ) +
        Number(totals.paye || 0) +
        Number(totals.heartEmployer || 0) +
        Number(
          totals.pensionEmployee || 0
        )
    ),
  },
});

const getPayrollRegister = async (req, res) => {
  try {
    const filter =
      await buildPayrollReportFilter(
        req.query
      );

    const limit = Math.min(
      1000,
      Math.max(
        1,
        Number(req.query.limit || 500)
      )
    );

    const [records, totalRecords] =
      await Promise.all([
        Payroll.find(filter)
          .sort({
            payDate: -1,
            createdAt: -1,
            _id: -1,
          })
          .limit(limit)
          .lean(),

        Payroll.countDocuments(filter),
      ]);

    const totals = addGovernmentLiabilities(
      buildPayrollTotals(records)
    );

    return res.json({
      success: true,
      message:
        "Payroll register generated successfully",
      filters: {
        employeeId:
          req.query.employeeId || "",
        status: req.query.status || "",
        payPeriod:
          req.query.payPeriod || "",
        periodFrom:
          req.query.periodFrom || "",
        periodTo:
          req.query.periodTo || "",
        branch: req.query.branch || "",
        compensationType:
          req.query.compensationType || "",
        statutoryTreatment:
          req.query.statutoryTreatment || "",
        legacy: req.query.legacy || "",
        search: req.query.search || "",
      },
      totalRecords,
      returnedRecords: records.length,
      totals,
      data: records,
    });
  } catch (error) {
    console.error(
      "Payroll register error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Could not generate Payroll register",
      error: error.message,
    });
  }
};

const getEmployeePayrollYtd = async (
  req,
  res
) => {
  try {
    const employeeId = String(
      req.params.employeeId || ""
    ).trim();

    const jamaicaYear = Number(
      getJamaicaToday().slice(0, 4)
    );

    const year = Number(
      req.query.year || jamaicaYear
    );

    if (
      !employeeId ||
      !Number.isInteger(year) ||
      year < 2000 ||
      year > 2100
    ) {
      return res.status(400).json({
        success: false,
        message:
          "A valid employee ID and year are required",
      });
    }

    const statuses =
      req.query.includeApproved === "true"
        ? ["Paid", "Approved"]
        : ["Paid"];

    const employee = await HREmployee.findOne({
      employeeId,
    })
      .select(
        "employeeId fullName jobTitle department branch employmentStatus payType payRate"
      )
      .lean();

    if (!employee) {
      return res.status(404).json({
        success: false,
        message: "Employee not found",
      });
    }

    const records = await Payroll.find({
      employeeId,
      payPeriod: {
        $regex: `^${year}-`,
      },
      status: {
        $in: statuses,
      },
    })
      .sort({
        payPeriod: 1,
        payDate: 1,
        createdAt: 1,
      })
      .lean();

    const totals = addGovernmentLiabilities(
      buildPayrollTotals(records)
    );

    return res.json({
      success: true,
      message:
        "Employee year-to-date Payroll generated successfully",
      year,
      includedStatuses: statuses,
      employee,
      totals,
      data: records,
    });
  } catch (error) {
    console.error(
      "Employee Payroll YTD error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Could not generate employee Payroll YTD",
      error: error.message,
    });
  }
};

const reassessPayrollCompliance = async (
  req,
  res
) => {
  try {
    const { payrollNumber } = req.params;

    const payroll = await Payroll.findOne({
      payrollNumber,
    });

    if (!payroll) {
      return res.status(404).json({
        success: false,
        message: "Payroll record not found",
      });
    }

    if (
      !["Pending", "Approved"].includes(
        payroll.status
      )
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Only Pending or Approved Payroll can be reassessed",
      });
    }

        const workedHours = Number(
      req.body.workedHours ??
        payroll.minimumWageAssessment
          ?.workedHours ??
        0
    );

    const beforeValues = {
      minimumWageAssessment:
        payroll.minimumWageAssessment,
    };

    payroll.minimumWageAssessment =
      await resolvePayrollMinimumWageAssessment({
        employeeId: payroll.employeeId,
        payPeriod: payroll.payPeriod,
        assessmentDate:
          payroll.payDate ||
          payroll.payPeriod,
        grossPay: payroll.grossPay,
        applicable:
          payroll.minimumWageAssessment
            ?.applicable !== false,
        workerCategory:
          payroll.minimumWageAssessment
            ?.workerCategory ||
          "General",
        manualWorkedHours: workedHours,
        attendancePeriodNumber:
          req.body.attendancePeriodNumber ||
          payroll.minimumWageAssessment
            ?.attendancePeriodNumber ||
          "",
      });

    await payroll.save();

    try {
      await writeAuditLog({
        req,
        action:
          "REASSESS_PAYROLL_COMPLIANCE",
        module: "Payroll",
        description:
          `Minimum-wage compliance reassessed for ` +
          `${payroll.payrollNumber}`,
        targetType: "Payroll",
        targetId: payroll.payrollNumber,
        beforeValues,
        afterValues: {
          minimumWageAssessment:
            payroll.minimumWageAssessment,
        },
        metadata: {
          employeeId: payroll.employeeId,
          employeeName:
            payroll.employeeName,
          payPeriod: payroll.payPeriod,
          payDate: payroll.payDate,
          workedHours,
          grossPay: payroll.grossPay,
        },
      });
    } catch (auditError) {
      console.error(
        "Payroll compliance reassessment audit error:",
        auditError
      );
    }

    return res.json({
      success: true,
      message:
        "Payroll compliance reassessed successfully",
      data: payroll,
    });
  } catch (error) {
    console.error(
      "Payroll compliance reassessment error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Could not reassess Payroll compliance",
      error: error.message,
    });
  }
};

const getPayroll = async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 10)));
    const skip = (page - 1) * limit;
    const filter = {};

    if (req.query.employeeId) {
      filter.employeeId = String(req.query.employeeId).trim();
    }

    if (req.query.payPeriod) {
      filter.payPeriod = String(req.query.payPeriod).trim();
    }

    if (req.query.status) {
      filter.status = String(req.query.status).trim();
    }

    const [total, payroll] = await Promise.all([
      Payroll.countDocuments(filter),
      Payroll.find(filter)
        .sort({ payDate: -1, createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit),
    ]);

    res.json({
      success: true,
      message: "Payroll records retrieved successfully",
      totalPayroll: total,
      data: payroll,
      pagination: {
        total,
        page,
        pages: Math.max(1, Math.ceil(total / limit)),
        limit,
      },
    });
  } catch (error) {
    console.error("Error getting payroll:", error);
    res.status(500).json({
      success: false,
      message: "Failed to retrieve payroll records",
      error: error.message,
    });
  }
};

/*
 * H12 employee-visible payslip serializer.
 *
 * Only information legitimately required for an employee
 * payslip is returned through self-service. Employer-side
 * contributions, internal compliance assessments, payment
 * accounts, statutory snapshots and internal workflow
 * evidence remain restricted to Payroll and Finance users.
 */

const serializeEmployeePayslip = (payroll = {}) => ({
  payrollNumber:
    payroll.payrollNumber || "",

  employeeId:
    payroll.employeeId || "",

  employeeName:
    payroll.employeeName || "",

  role:
    payroll.role || "",

  payPeriod:
    payroll.payPeriod || "",

  payDate:
    payroll.payDate || null,

  payFrequency:
    payroll.payFrequency || "",

  compensationType:
    payroll.compensationType || "",

  compensationCategory:
    payroll.compensationCategory || "",

  compensationComponentName:
    payroll.compensationComponentName || "",

  compensationAmount:
    Number(
      payroll.compensationAmount || 0
    ),

  compensationCurrency:
    payroll.compensationCurrency ||
    "JMD",

  compensationRateUnit:
    payroll.compensationRateUnit || "",

  bonusLines: payroll.bonusLines || [], bonusTotal: payroll.bonusTotal || 0,
  grossPay:
    Number(payroll.grossPay || 0),

  deductions:
    Number(
      payroll.deductions ||
      payroll.totalDeductions ||
      0
    ),

  nisEmployee:
    Number(
      payroll.nisEmployee || 0
    ),

  nhtEmployee:
    Number(
      payroll.nhtEmployee || 0
    ),

  educationTax:
    Number(
      payroll.educationTax || 0
    ),

  incomeTax:
    Number(
      payroll.incomeTax || 0
    ),

  pensionEmployee:
    Number(
      payroll.pensionEmployee || 0
    ),

  totalDeductions:
    Number(
      payroll.totalDeductions || 0
    ),

  netPayBeforeAdvance:
    Number(
      payroll.netPayBeforeAdvance ||
      payroll.netPay ||
      0
    ),

  advanceRecovery:
    Number(
      payroll.advanceRecovery || 0
    ),

  advanceRecoveries:
    Array.isArray(
      payroll.advanceRecoveries
    )
      ? payroll.advanceRecoveries.map(
          (recovery) => ({
            advanceNumber:
              recovery.advanceNumber || "",

            amount:
              Number(
                recovery.amount ||
                recovery.recoveryAmount ||
                0
              ),
          })
        )
      : [],

  netPay:
    Number(payroll.netPay || 0),

  status:
    payroll.status || "",

  approvedAt:
    payroll.approvedAt || null,

  paidAt:
    payroll.paidAt || null,
});

const getMyPayroll = async (req, res) => {
  // A shared workstation should not cache a personal payslip response.
  res.set("Cache-Control", "private, no-store");

  try {
    const userId = String(req.user?.userId || "").trim();
    const linkedEmployeeId = String(
      req.user?.linkedEmployeeId || ""
    ).trim();

    if (!userId || !linkedEmployeeId) {
      return res.status(403).json({
        success: false,
        message:
          "Your login is not fully linked to an HR employee profile. " +
          "Ask an administrator to verify the link before viewing payslips.",
      });
    }

    // Check both directions. Never choose the first profile if two
    // employee records point to the same login.
    const profiles = await HREmployee.find({ linkedUserId: userId })
      .select("employeeId fullName")
      .limit(2)
      .lean();

    if (
      profiles.length !== 1 ||
      String(profiles[0].employeeId || "").trim() !== linkedEmployeeId
    ) {
      return res.status(403).json({
        success: false,
        message:
          "Your login and HR employee record do not have a unique matching " +
          "link. Ask an administrator to review the link.",
      });
    }

    const payroll = await Payroll.find({
      employeeId: linkedEmployeeId,
      status: { $in: ["Approved", "Paid"] },
    })
      .sort({ payDate: -1, createdAt: -1, _id: -1 })
      .lean();

    const data = payroll.map(serializeEmployeePayslip);

    await writeAuditLog({
      req,
      action: "Payslips Viewed",
      module: "Payroll",
      description: "Employee accessed their own payslips.",
      targetType: "HREmployee",
      targetId: linkedEmployeeId,
      metadata: {
        employeeId: linkedEmployeeId,
        recordCount: data.length,
        accessScope: "Employee Self Service",
        legacyRecordsIncluded: 0,
      },
    });

    return res.json({
      success: true,
      message: "Your payslips were retrieved successfully.",
      totalRecords: data.length,
      data,
    });
  } catch (error) {
    console.error("Error getting employee payslips:", error);
    return res.status(500).json({
      success: false,
      message: "Could not retrieve your payslips.",
    });
  }
};

const previewPayroll = async (req, res) => {
  try {
    const {
      grossPay,
      pensionEmployee = 0,
      payPeriod,
      payDate,
      payFrequency = "Monthly",
      employeeId = "",
      compensationType = "Salary",
      statutoryTreatment = "Standard",
      targetNetPay = 0,
      statutoryExemption = {},
            workedHours = 0,
      minimumWageApplicable = true,
      workerCategory = "General",
      attendancePeriodNumber = "",
      applyEmployeeAdvances = true,
      requestedAdvanceRecovery,
    } = req.body;

        if (
      !payPeriod ||
      (
        !String(employeeId || "").trim() &&
        Number(grossPay || 0) <= 0
      )
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Pay period is required. Gross pay is also required for manual payroll.",
      });
    }

    const normalizedStatutoryTreatment =
      STATUTORY_TREATMENTS.includes(
        statutoryTreatment
      )
        ? statutoryTreatment
        : "Standard";

    /*
     * Establish an initial calculation date so the effective
     * compensation record can be resolved.
     */
    const requestedPayFrequency =
      payFrequency || "Monthly";

    const initialScheduledPayDate =
      requestedPayFrequency === "Monthly"
        ? getScheduledMonthlyPayDate(
            payPeriod
          )
        : normalizePayrollDate(
            payDate || payPeriod
          );

    const cashRow = employeeId ? await PayrollCash.findById(cashKey(employeeId,payPeriod)).lean() : null;
    if (cashRow?.postedPayroll) cashError("This cash payment is already reconciled.");
    const initialCalculationDate =
      normalizePayrollDate(cashRow?.day || initialScheduledPayDate);

    let resolvedCompensation =
      await resolvePayrollCompensation({
        employeeId,
        calculationDate:
          initialCalculationDate,
        requestedGrossPay: grossPay,
        requestedPayFrequency,
        requestedCompensationType:
          compensationType,
      });

    let finalPayFrequency =
      resolvedCompensation.payFrequency;

    let scheduledPayDate =
      finalPayFrequency === "Monthly"
        ? getScheduledMonthlyPayDate(
            payPeriod
          )
        : normalizePayrollDate(
            payDate || payPeriod
          );

    let calculationDate =
      normalizePayrollDate(cashRow?.day || scheduledPayDate);

    /*
     * If resolving compensation changed the payroll frequency,
     * resolve it again using the final payroll calculation date.
     */
    if (
      formatDateForComparison(
        calculationDate
      ) !==
      formatDateForComparison(
        initialCalculationDate
      )
    ) {
      resolvedCompensation =
        await resolvePayrollCompensation({
          employeeId,
          calculationDate,
          requestedGrossPay: grossPay,
          requestedPayFrequency:
            finalPayFrequency,
          requestedCompensationType:
            compensationType,
        });

      finalPayFrequency =
        resolvedCompensation.payFrequency;

      scheduledPayDate =
        finalPayFrequency === "Monthly"
          ? getScheduledMonthlyPayDate(
              payPeriod
            )
          : normalizePayrollDate(
              payDate || payPeriod
            );

      calculationDate =
        normalizePayrollDate(cashRow?.day || scheduledPayDate);
    }

    const resolvedGrossPay =
  resolvedCompensation.grossPay;

const normalizedCompensationType =
  resolvedCompensation.compensationType;

const leavePayrollAssessment =
  await resolvePayrollLeaveAssessment({
    employeeId,
    payPeriod,
    baseGrossPay:
      resolvedGrossPay,
    attendancePeriodNumber,
  });

  if (leavePayrollAssessment.assessmentStatus === "Review Required") {
  return res.status(409).json({
    success: false,
    message: leavePayrollAssessment.warning,
    data: { leavePayrollAssessment },
  });
}


let leaveAdjustedGrossPay =
  leavePayrollAssessment
    .assessmentStatus === "Ready"
    ? leavePayrollAssessment
        .adjustedGrossPay
    : resolvedGrossPay;

const {bonusLines, bonusTotal} = parsePayrollBonuses(req.body.bonusLines);
if (bonusTotal && !["Payroll Ready","Locked"].includes(leavePayrollAssessment.attendancePeriodStatus)) throw new Error("Review attendance and mark it Payroll Ready before adding bonuses.");
if (bonusTotal && normalizedStatutoryTreatment === "Employer-Assisted Net Pay" && !(Number(targetNetPay)>0)) throw new Error("Enter the total requested take-home including bonuses.");
leaveAdjustedGrossPay = roundMoney(leaveAdjustedGrossPay + bonusTotal);
validateStatutorySelection({
      statutoryTreatment:
        normalizedStatutoryTreatment,
      compensationType:
        normalizedCompensationType,
      statutoryExemption,
      user: req.user,
    });

    const ytdNisContext =
      await getPriorYtdNisContext({
        employeeId,
        payDate:
          calculationDate,
      });

    let calculation;
    let finalTargetNetPay = 0;
    let employerSupportAllowance = 0;

    if (
      normalizedStatutoryTreatment ===
      "Employer-Assisted Net Pay"
    ) {
      const assistedResult =
        await calculateEmployerAssistedPayroll({
          baseGrossPay:
  leaveAdjustedGrossPay,
          targetNetPay,
          pensionEmployee: Number(pensionEmployee || 0),
          payPeriod,
          payDate: calculationDate,
                    payFrequency:
            finalPayFrequency,
          priorYtdNisInsurablePay:
            ytdNisContext
              .priorYtdNisInsurablePay,
        });

      calculation = assistedResult.calculation;
      finalTargetNetPay = assistedResult.targetNetPay;
      employerSupportAllowance =
        assistedResult.employerSupportAllowance;
    } else {
            calculation = await calculateJamaicanPayroll({
        grossPay:
  leaveAdjustedGrossPay,
        pensionEmployee,
        payPeriod,
        payDate: calculationDate,
        payFrequency:
          finalPayFrequency,
        priorYtdNisInsurablePay:
          ytdNisContext
            .priorYtdNisInsurablePay,
      });
    }

    if (
      normalizedStatutoryTreatment ===
      "Documented Exemption"
    ) {
      calculation = applyDocumentedExemption(calculation);
    }
    if(formatDateForComparison(calculationDate).startsWith("2027-")||String(payPeriod).startsWith("2027-")){
      Object.assign(calculation,{payPeriod,payDate:calculationDate,payFrequency:finalPayFrequency,statutoryTreatment:normalizedStatutoryTreatment});
      await resolveHeart(calculation,"preview");
    }

    const applyEmployeeStatutoryDeductions =
      normalizedStatutoryTreatment !==
      "Documented Exemption";

    const applyEmployerStatutoryContributions =
      normalizedStatutoryTreatment !==
      "Documented Exemption";

        const minimumWageAssessment =
      await resolvePayrollMinimumWageAssessment({
        employeeId,
        payPeriod,
        assessmentDate: calculationDate,
        grossPay: calculation.grossPay,
        applicable: normalizeBoolean(
          minimumWageApplicable,
          true
        ),
        workerCategory,
        manualWorkedHours: workedHours,
        attendancePeriodNumber,
      });

    const shouldApplyAdvances = normalizeBoolean(
      applyEmployeeAdvances,
      true
    );

    const recoveryPlan = shouldApplyAdvances
      ? await buildEmployeeAdvanceRecoveryPlan({
          employeeId,
          payPeriod,
          availableNetPay: calculation.netPay,
          requestedRecoveryAmount:
            requestedAdvanceRecovery,
        })
      : {
          totalAdvanceRecovery: 0,
          allocations: [],
        };

    const netPayBeforeAdvance = calculation.netPay;

    const finalNetPay = roundMoney(
      netPayBeforeAdvance -
        recoveryPlan.totalAdvanceRecovery
    );

    return res.json({
      success: true,
      message: "Payroll preview calculated successfully",
      data: {
                ...calculation,
        bonusLines, bonusTotal,
        ytdNisContext: {
          priorYtdNisInsurablePay:
            ytdNisContext
              .priorYtdNisInsurablePay,
          includedPayrollNumbers:
            ytdNisContext
              .includedPayrollNumbers,
        },
                scheduledPayDate,
        payDate: calculationDate,
        cashRecorded: cashRow ? {amount:cashRow.amount,account:cashRow.account,day:cashRow.day,revision:cashRow.revision}:null,
        payFrequency:
          finalPayFrequency,

        compensationType:
          normalizedCompensationType,

        compensationSource:
          resolvedCompensation
            .compensationSource,

        compensationNumber:
          resolvedCompensation
            .compensationSnapshot
            .compensationNumber,

        compensationCategory:
          resolvedCompensation
            .compensationSnapshot
            .compensationCategory,

        compensationComponentCode:
          resolvedCompensation
            .compensationSnapshot
            .compensationComponentCode,

        compensationComponentName:
          resolvedCompensation
            .compensationSnapshot
            .compensationComponentName,

        compensationAmount:
          resolvedCompensation
            .compensationSnapshot
            .compensationAmount,

        compensationCurrency:
          resolvedCompensation
            .compensationSnapshot
            .compensationCurrency,

        compensationRateUnit:
          resolvedCompensation
            .compensationSnapshot
            .compensationRateUnit,

        compensationEffectiveFrom:
          resolvedCompensation
            .compensationSnapshot
            .compensationEffectiveFrom,

        compensationEffectiveTo:
          resolvedCompensation
            .compensationSnapshot
            .compensationEffectiveTo,

        compensationResolvedAsOf:
          resolvedCompensation
            .compensationSnapshot
            .compensationResolvedAsOf,

        statutoryTreatment:
          normalizedStatutoryTreatment,
        applyEmployeeStatutoryDeductions,
        applyEmployerStatutoryContributions,
        targetNetPay: finalTargetNetPay,
employerSupportAllowance,
leavePayrollAssessment,
minimumWageAssessment,
netPayBeforeAdvance,
        advanceRecovery:
          recoveryPlan.totalAdvanceRecovery,
        advanceRecoveries:
          recoveryPlan.allocations,
        netPay: finalNetPay,
      },
    });
  } catch (error) {
    console.error("Error previewing Payroll:", error);

    return res.status(400).json({
      success: false,
      message:
        error.message ||
        "Could not calculate Payroll preview",
    });
  }
};

const createPayroll = async (req, res) => {
  try {
    const {
      employeeId,
      employeeName,
      role,
      payPeriod,
      payDate,
      payFrequency,
      grossPay,
      pensionEmployee = 0,
      paidFromAccountNumber,
      compensationType = "Salary",
      statutoryTreatment = "Standard",
      targetNetPay = 0,
      statutoryExemption = {},
            workedHours = 0,
      workerCategory = "General",
      attendancePeriodNumber = "",
      applyEmployeeAdvances = true,
      requestedAdvanceRecovery,
    } = req.body;

        if (
      !payPeriod ||
      !paidFromAccountNumber ||
      (
        !String(employeeId || "").trim() &&
        Number(grossPay || 0) <= 0
      )
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Pay period and payment account are required. " +
          "Gross pay is also required for manual payroll.",
      });
    }

        let normalizedCompensationType =
      COMPENSATION_TYPES.includes(
        compensationType
      )
        ? compensationType
        : "Salary";

    const normalizedStatutoryTreatment =
      STATUTORY_TREATMENTS.includes(statutoryTreatment)
        ? statutoryTreatment
        : "Standard";

    let finalEmployeeId = "";
    let finalEmployeeName = String(
      employeeName || ""
    ).trim();
    let finalRole = String(role || "").trim();
    let finalPayFrequency =
      payFrequency || "Monthly";

        let enteredGrossPay = roundMoney(
      grossPay
    );

    if (employeeId) {
      const employee = await HREmployee.findOne({
        employeeId,
      });

      if (!employee) {
        return res.status(404).json({
          success: false,
          message: "Selected employee not found",
        });
      }

      if (employee.employmentStatus !== "Active") {
        return res.status(400).json({
          success: false,
          message:
            "Payroll can only be created for an active employee",
        });
      }

      if (employee.payrollEnabled === false) {
        return res.status(400).json({
          success: false,
          message:
            "Payroll is disabled for the selected employee",
        });
      }

      finalEmployeeId = employee.employeeId;
      finalEmployeeName = employee.fullName;
      finalRole = employee.jobTitle;

      if (!payFrequency) {
        finalPayFrequency =
          employee.payType === "Weekly Wage"
            ? "Weekly"
            : "Monthly";
      }
    }

    if (!finalEmployeeName || !finalRole) {
      return res.status(400).json({
        success: false,
        message: "Employee name and role are required",
      });
    }

    const duplicatePayroll = finalEmployeeId
      ? await Payroll.findOne({
          employeeId: finalEmployeeId,
          payPeriod,
          status: {
            $nin: ["Reversed", "Cancelled"],
          },
        })
      : null;

    if (duplicatePayroll) {
      return res.status(409).json({
        success: false,
        message:
          `${finalEmployeeName} already has Payroll ` +
          `${duplicatePayroll.payrollNumber} for ${payPeriod}`,
      });
    }

    const selectedFinancialAccount =
      await FinancialAccount.findOne({
        accountNumber: paidFromAccountNumber,
        status: "Active",
        accountType: {
          $in: ["Bank", "Cash"],
        },
      });

    if (!selectedFinancialAccount) {
      return res.status(404).json({
        success: false,
        message:
          "Select an active Bank or Cash account for Payroll payment",
      });
    }

    if (
      !selectedFinancialAccount.linkedChartAccountCode
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Selected Payroll payment account is not linked to a Chart of Accounts code.",
      });
    }

    const cashRow = finalEmployeeId ? await PayrollCash.findById(cashKey(finalEmployeeId,payPeriod)).lean() : null;
    if (cashRow?.postedPayroll) cashError("This cash payment is already reconciled.");
            let scheduledPayDate =
      finalPayFrequency === "Monthly"
        ? getScheduledMonthlyPayDate(
            payPeriod
          )
        : normalizePayrollDate(
            payDate || payPeriod
          );

    let calculationDate =
      normalizePayrollDate(cashRow?.day || scheduledPayDate);

    /*
     * Resolve the employee's Active H2 compensation record.
     * The request gross pay and compensation type cannot
     * override controlled employee compensation.
     */
    let resolvedCompensation =
      await resolvePayrollCompensation({
        employeeId: finalEmployeeId,
        calculationDate,
        requestedGrossPay:
          enteredGrossPay,
        requestedPayFrequency:
          finalPayFrequency,
        requestedCompensationType:
          normalizedCompensationType,
      });

    const initiallyResolvedDate =
      formatDateForComparison(
        calculationDate
      );

    finalPayFrequency =
      resolvedCompensation.payFrequency;

    scheduledPayDate =
      finalPayFrequency === "Monthly"
        ? getScheduledMonthlyPayDate(
            payPeriod
          )
        : normalizePayrollDate(
            payDate || payPeriod
          );

    calculationDate =
      normalizePayrollDate(cashRow?.day || scheduledPayDate);

    /*
     * Resolve again if the controlled pay frequency changed
     * the final calculation date.
     */
    if (
      formatDateForComparison(
        calculationDate
      ) !== initiallyResolvedDate
    ) {
      resolvedCompensation =
        await resolvePayrollCompensation({
          employeeId:
            finalEmployeeId,
          calculationDate,
          requestedGrossPay:
            enteredGrossPay,
          requestedPayFrequency:
            finalPayFrequency,
          requestedCompensationType:
            normalizedCompensationType,
        });

      finalPayFrequency =
        resolvedCompensation.payFrequency;
    }

    enteredGrossPay =
  resolvedCompensation.grossPay;

normalizedCompensationType =
  resolvedCompensation.compensationType;

const leavePayrollAssessment =
  await resolvePayrollLeaveAssessment({
    employeeId:
      finalEmployeeId,
    payPeriod,
    baseGrossPay:
      enteredGrossPay,
    attendancePeriodNumber,
  });

if (
  leavePayrollAssessment
    .assessmentStatus ===
  "Review Required"
) {
  const error = new Error(
    leavePayrollAssessment.warning ||
      "Leave payroll effects require review before payroll can be created."
  );

  error.statusCode = 409;
  error.data =
    leavePayrollAssessment;

  throw error;
}

const compensationGrossPay =
  enteredGrossPay;

if (
  leavePayrollAssessment
    .assessmentStatus === "Ready"
) {
  enteredGrossPay =
    leavePayrollAssessment
      .adjustedGrossPay;
}
const {bonusLines, bonusTotal} = parsePayrollBonuses(req.body.bonusLines);
if (bonusTotal && !["Payroll Ready","Locked"].includes(leavePayrollAssessment.attendancePeriodStatus)) throw new Error("Review attendance and mark it Payroll Ready before adding bonuses.");
if (bonusTotal && normalizedStatutoryTreatment === "Employer-Assisted Net Pay" && !(Number(targetNetPay)>0)) throw new Error("Enter the total requested take-home including bonuses.");
enteredGrossPay = roundMoney(enteredGrossPay + bonusTotal);

validateStatutorySelection({
      statutoryTreatment:
        normalizedStatutoryTreatment,
      compensationType:
        normalizedCompensationType,
      statutoryExemption,
      user: req.user,
    });

    const ytdNisContext =
      await getPriorYtdNisContext({
        employeeId:
          finalEmployeeId,
        payDate:
          calculationDate,
      });

    let payrollBreakdown;
    let finalTargetNetPay = 0;
    let employerSupportAllowance = 0;

    if (
      normalizedStatutoryTreatment ===
      "Employer-Assisted Net Pay"
    ) {
      const assistedResult =
        await calculateEmployerAssistedPayroll({
          baseGrossPay: enteredGrossPay,
          targetNetPay,
          pensionEmployee: Number(
            pensionEmployee || 0
          ),
          payPeriod,
          payDate: calculationDate,
          payFrequency:
            finalPayFrequency,
          priorYtdNisInsurablePay:
            ytdNisContext
              .priorYtdNisInsurablePay,
        });

      payrollBreakdown =
        assistedResult.calculation;
      finalTargetNetPay =
        assistedResult.targetNetPay;
      employerSupportAllowance =
        assistedResult.employerSupportAllowance;
    } else {
      payrollBreakdown =
        await calculateJamaicanPayroll({
          grossPay: enteredGrossPay,
          pensionEmployee: Number(
            pensionEmployee || 0
          ),
          payPeriod,
          payDate: calculationDate,
          payFrequency:
            finalPayFrequency,
          priorYtdNisInsurablePay:
            ytdNisContext
              .priorYtdNisInsurablePay,
        });
    }

    if (
      normalizedStatutoryTreatment ===
      "Documented Exemption"
    ) {
      payrollBreakdown =
        applyDocumentedExemption(
          payrollBreakdown
        );
    }

    if(formatDateForComparison(calculationDate).startsWith("2027-")||String(payPeriod).startsWith("2027-")){
      Object.assign(payrollBreakdown,{payPeriod,payDate:calculationDate,payFrequency:finalPayFrequency,statutoryTreatment:normalizedStatutoryTreatment});
      await resolveHeart(payrollBreakdown,"preview");
    }
    if (payrollBreakdown.netPay < 0) {
      return res.status(400).json({
        success: false,
        message:
          "Payroll deductions cannot exceed gross pay",
      });
    }

    const applyEmployeeStatutoryDeductions =
      normalizedStatutoryTreatment !==
      "Documented Exemption";

    const applyEmployerStatutoryContributions =
      normalizedStatutoryTreatment !==
      "Documented Exemption";

        const minimumWageAssessment =
      await resolvePayrollMinimumWageAssessment({
        employeeId: finalEmployeeId,
        payPeriod,
        assessmentDate: calculationDate,
        grossPay:
          payrollBreakdown.grossPay,
        applicable: true,
        workerCategory,
        manualWorkedHours: workedHours,
        attendancePeriodNumber:
  leavePayrollAssessment
    .attendancePeriodNumber ||
  attendancePeriodNumber,
      });

    const shouldApplyAdvances = normalizeBoolean(
      applyEmployeeAdvances,
      true
    );

    const netPayBeforeAdvance =
      payrollBreakdown.netPay;

    const recoveryPlan = shouldApplyAdvances
      ? await buildEmployeeAdvanceRecoveryPlan({
          employeeId: finalEmployeeId,
          payPeriod,
          availableNetPay:
            netPayBeforeAdvance,
          requestedRecoveryAmount:
            requestedAdvanceRecovery,
        })
      : {
          totalAdvanceRecovery: 0,
          allocations: [],
        };

    payrollBreakdown.netPayBeforeAdvance =
      netPayBeforeAdvance;

    payrollBreakdown.advanceRecovery =
      recoveryPlan.totalAdvanceRecovery;

    payrollBreakdown.advanceRecoveries =
      recoveryPlan.allocations;

    payrollBreakdown.netPay = roundMoney(
      netPayBeforeAdvance -
        recoveryPlan.totalAdvanceRecovery
    );

    const exemptionRecord =
      normalizedStatutoryTreatment ===
      "Documented Exemption"
        ? {
            reason: String(
              statutoryExemption.reason || ""
            ).trim(),
            legalBasis: String(
              statutoryExemption.legalBasis || ""
            ).trim(),
            supportingReference: String(
              statutoryExemption.supportingReference ||
                ""
            ).trim(),
            supportingDocumentUrl: String(
              statutoryExemption.supportingDocumentUrl ||
                ""
            ).trim(),
            effectiveFrom:
              statutoryExemption.effectiveFrom ||
              null,
            effectiveTo:
              statutoryExemption.effectiveTo ||
              null,
            authorizedBy: getUserName(req.user),
            authorizedAt: new Date(),
          }
        : undefined;

    if(cashRow&&!cashRow.funding)cashError("Post the cash to clearing before creating payroll.");
    matchCash(cashRow,{employeeId:finalEmployeeId,payPeriod,paidFromAccountNumber,payDate:calculationDate,
      netPay:payrollBreakdown.netPay,cashRevision:req.body.cashRevision});
    const newPayroll = await Payroll.create({
      cashRevision:cashRow?.revision, originalSchedule:cashRow?scheduledPayDate:undefined,
        bonusLines, bonusTotal,
      payrollNumber: `PAY-${Date.now()}`,
      employeeId: finalEmployeeId,
      employeeName: finalEmployeeName,
      role: finalRole,
      payPeriod,
      payDate: calculationDate,
      payFrequency: finalPayFrequency,

            compensationType:
        normalizedCompensationType,

      compensationSource:
        resolvedCompensation
          .compensationSource,

      compensationRecordId:
        resolvedCompensation
          .compensationSnapshot
          .compensationRecordId,

      compensationNumber:
        resolvedCompensation
          .compensationSnapshot
          .compensationNumber,

      compensationCategory:
        resolvedCompensation
          .compensationSnapshot
          .compensationCategory,

      compensationComponentCode:
        resolvedCompensation
          .compensationSnapshot
          .compensationComponentCode,

      compensationComponentName:
        resolvedCompensation
          .compensationSnapshot
          .compensationComponentName,

      compensationAmount:
        resolvedCompensation
          .compensationSnapshot
          .compensationAmount,

      compensationCurrency:
        resolvedCompensation
          .compensationSnapshot
          .compensationCurrency,

      compensationRateUnit:
        resolvedCompensation
          .compensationSnapshot
          .compensationRateUnit,

      compensationEffectiveFrom:
        resolvedCompensation
          .compensationSnapshot
          .compensationEffectiveFrom,

      compensationEffectiveTo:
        resolvedCompensation
          .compensationSnapshot
          .compensationEffectiveTo,

      compensationResolvedAsOf:
        resolvedCompensation
          .compensationSnapshot
          .compensationResolvedAsOf,

      statutoryTreatment:
        normalizedStatutoryTreatment,

      applyEmployeeStatutoryDeductions,

      applyEmployerStatutoryContributions,

      targetNetPay: finalTargetNetPay,

      employerSupportAllowance,

      statutoryExemption: exemptionRecord,

      minimumWageAssessment,

leavePayrollAssessment,

grossPay:
  payrollBreakdown.grossPay,

      statutoryIncome:
        payrollBreakdown.statutoryIncome,

      chargeableIncome:
        payrollBreakdown.chargeableIncome,

      nisInsurablePay:
        payrollBreakdown.nisInsurablePay,

      deductions:
        payrollBreakdown.totalDeductions,

      nisEmployee:
        payrollBreakdown.nisEmployee,

      nhtEmployee:
        payrollBreakdown.nhtEmployee,

      educationTax:
        payrollBreakdown.educationTax,

      incomeTax:
        payrollBreakdown.incomeTax,

      pensionEmployee:
        payrollBreakdown.pensionEmployee,

      totalDeductions:
        payrollBreakdown.totalDeductions,

      netPayBeforeAdvance:
        payrollBreakdown.netPayBeforeAdvance,

      advanceRecovery:
        payrollBreakdown.advanceRecovery,

      advanceRecoveries:
        payrollBreakdown.advanceRecoveries,

      netPay: payrollBreakdown.netPay,

      nisEmployer:
        payrollBreakdown.nisEmployer,

      nhtEmployer:
        payrollBreakdown.nhtEmployer,

      educationTaxEmployer:
        payrollBreakdown.educationTaxEmployer,

      heartEmployer:
        payrollBreakdown.heartEmployer,

      totalEmployerContributions:
        payrollBreakdown.totalEmployerContributions,

      totalPayrollCost:
        payrollBreakdown.totalPayrollCost,

      statutoryRuleId:
        payrollBreakdown.statutoryRuleId,

      statutoryRuleCode:
        payrollBreakdown.statutoryRuleCode,

      statutoryRuleEffectiveFrom:
        payrollBreakdown.statutoryRuleEffectiveFrom,

      statutoryRuleSnapshot:
        payrollBreakdown.statutoryRuleSnapshot,

      calculationMode: "Automatic",

      paidFromAccountNumber,

      paidFromAccountName:
        selectedFinancialAccount.accountName,

      status: "Pending",

            createdBy: getUserName(req.user),
      createdByUserId: req.user.userId,
    });

    try {
      if (req.user) {
        await writeAuditLog({
          req,
          action: "CREATE_PAYROLL_PENDING",
          module: "Payroll",
          description:
            `Pending Payroll ${newPayroll.payrollNumber} created ` +
            `for ${newPayroll.employeeName}`,
          targetType: "Payroll",
          targetId: newPayroll.payrollNumber,
          metadata: {
            employeeId: newPayroll.employeeId,
            employeeName:
              newPayroll.employeeName,
            payPeriod: newPayroll.payPeriod,
                        compensationType:
              newPayroll.compensationType,
            compensationSource:
              newPayroll.compensationSource,
            compensationNumber:
              newPayroll.compensationNumber,
            compensationAmount:
              newPayroll.compensationAmount,
            compensationEffectiveFrom:
              newPayroll.compensationEffectiveFrom,
            statutoryTreatment:
              newPayroll.statutoryTreatment,
            applyEmployeeStatutoryDeductions:
              newPayroll.applyEmployeeStatutoryDeductions,
            applyEmployerStatutoryContributions:
              newPayroll.applyEmployerStatutoryContributions,
        bonusLines, bonusTotal,
           enteredGrossPay,
compensationGrossPay,

leavePayrollAssessment:
  newPayroll
    .leavePayrollAssessment,

grossPay:
  newPayroll.grossPay,

targetNetPay:
  newPayroll.targetNetPay,
            employerSupportAllowance:
              newPayroll.employerSupportAllowance,
            totalEmployeeDeductions:
              newPayroll.totalDeductions,
            netPayBeforeAdvance:
              newPayroll.netPayBeforeAdvance,
            advanceRecovery:
              newPayroll.advanceRecovery,
            netPay: newPayroll.netPay,
            totalEmployerContributions:
              newPayroll.totalEmployerContributions,
            totalPayrollCost:
              newPayroll.totalPayrollCost,
            statutoryRuleCode:
              newPayroll.statutoryRuleCode,
            minimumWageAssessment:
              newPayroll.minimumWageAssessment,
            statutoryExemption:
              newPayroll.statutoryTreatment ===
              "Documented Exemption"
                ? newPayroll.statutoryExemption
                : undefined,
            paidFromAccountNumber:
              newPayroll.paidFromAccountNumber,
            paidFromAccountName:
              newPayroll.paidFromAccountName,
            status: newPayroll.status,
          },
        });
      }
    } catch (auditError) {
      console.error(
        "Audit log error while creating pending Payroll:",
        auditError
      );
    }

    return res.status(201).json({
      success: true,
      message:
        "Payroll record created successfully and is pending approval",
      data: newPayroll,
    });
  } catch (error) {
    console.error(
      "Error creating Payroll:",
      error
    );

    return res
  .status(
    error.statusCode || 400
  )
  .json({
    success: false,
    message:
      error.message ||
      "Failed to create Payroll record",
    ...(error.data
      ? {
          data: error.data,
        }
      : {}),
  });
  }
};

const executePayrollController = async ({
  controller,
  req,
  body,
}) => {
  return new Promise((resolve) => {
    let statusCode = 200;

    const internalResponse = {
      status(code) {
        statusCode = code;
        return internalResponse;
      },

      json(payload) {
        resolve({
          statusCode,
          payload,
        });

        return internalResponse;
      },
    };

    const internalRequest = {
      ...req,
      body,
      params: {},
      query: {},
    };

    Promise.resolve(
      controller(
        internalRequest,
        internalResponse
      )
    ).catch((error) => {
      resolve({
        statusCode: 500,
        payload: {
          success: false,
          message:
            error.message ||
            "Internal Payroll processing failed",
        },
      });
    });
  });
};

const validateBatchRequest = ({
  records,
  maximumRecords = 100,
}) => {
  if (
    !Array.isArray(records) ||
    records.length === 0
  ) {
    throw new Error(
      "Batch Payroll requires at least one employee record."
    );
  }

  if (records.length > maximumRecords) {
    throw new Error(
      `A maximum of ${maximumRecords} employees can be processed in one Payroll batch.`
    );
  }

  const duplicateEmployeeIds = [];

  const employeeIds = records
    .map((record) =>
      String(
        record?.employeeId || ""
      ).trim()
    )
    .filter(Boolean);

  const employeeIdCounts =
    employeeIds.reduce(
      (counts, employeeId) => ({
        ...counts,
        [employeeId]:
          Number(counts[employeeId] || 0) +
          1,
      }),
      {}
    );

  Object.entries(employeeIdCounts).forEach(
    ([employeeId, count]) => {
      if (count > 1) {
        duplicateEmployeeIds.push(
          employeeId
        );
      }
    }
  );

  if (duplicateEmployeeIds.length) {
    throw new Error(
      "The following employees appear more than once in the batch: " +
        duplicateEmployeeIds.join(", ")
    );
  }
};

const buildBatchRecordBody = ({
  defaults,
  record,
}) => ({
  ...(defaults || {}),
  ...(record || {}),
  employeeId: String(
    record?.employeeId || ""
  ).trim(),
});

const previewPayrollBatch = async (
  req,
  res
) => {
  try {
    const {
      records = [],
      defaults = {},
    } = req.body;

    validateBatchRequest({
      records,
    });

    const results = [];

    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];

      const body = buildBatchRecordBody({
        defaults,
        record,
      });

      const existingPayroll =
  body.employeeId &&
  body.payPeriod
    ? await Payroll.findOne({
        employeeId:
          body.employeeId,
        payPeriod:
          body.payPeriod,
        status: {
          $nin: [
            "Reversed",
            "Cancelled",
          ],
        },
      })
        .select(
          "payrollNumber employeeName status payPeriod"
        )
        .lean()
    : null;

if (existingPayroll) {
  results.push({
    rowNumber: index + 1,
    employeeId:
      body.employeeId,
    employeeName:
      existingPayroll.employeeName ||
      String(
        record?.employeeName || ""
      ).trim(),
    success: false,
    statusCode: 409,
    message:
      `${existingPayroll.employeeName} already has Payroll ` +
      `${existingPayroll.payrollNumber} for ${existingPayroll.payPeriod} ` +
      `with status ${existingPayroll.status}.`,
    data: {
      existingPayrollNumber:
        existingPayroll.payrollNumber,
      existingStatus:
        existingPayroll.status,
      payPeriod:
        existingPayroll.payPeriod,
    },
  });

  continue;
}

      const result =
        await executePayrollController({
          controller: previewPayroll,
          req,
          body,
        });

      results.push({
        rowNumber: index + 1,
        employeeId:
          body.employeeId || "",
        employeeName:
          String(
            record?.employeeName || ""
          ).trim(),
        success:
          result.statusCode >= 200 &&
          result.statusCode < 300 &&
          result.payload?.success !== false,
        statusCode: result.statusCode,
        message:
          result.payload?.message || "",
        data:
          result.payload?.data || null,
      });
    }

    const successfulRecords =
      results.filter(
        (result) => result.success
      );

    const failedRecords =
      results.filter(
        (result) => !result.success
      );

    const totals =
      successfulRecords.reduce(
        (summary, result) => {
          const payroll =
            result.data || {};

          summary.grossPay =
            roundMoney(
              summary.grossPay +
                Number(
                  payroll.grossPay || 0
                )
            );

          summary.totalEmployeeDeductions =
            roundMoney(
              summary.totalEmployeeDeductions +
                Number(
                  payroll.totalDeductions ??
                    payroll.totalEmployeeDeductions ??
                    0
                )
            );

          summary.netPayBeforeAdvance =
            roundMoney(
              summary.netPayBeforeAdvance +
                Number(
                  payroll.netPayBeforeAdvance ||
                    0
                )
            );

          summary.advanceRecovery =
            roundMoney(
              summary.advanceRecovery +
                Number(
                  payroll.advanceRecovery ||
                    0
                )
            );

          summary.netPay =
            roundMoney(
              summary.netPay +
                Number(
                  payroll.netPay || 0
                )
            );

          summary.totalEmployerContributions =
            roundMoney(
              summary.totalEmployerContributions +
                Number(
                  payroll.totalEmployerContributions ||
                    0
                )
            );

          summary.totalPayrollCost =
            roundMoney(
              summary.totalPayrollCost +
                Number(
                  payroll.totalPayrollCost ||
                    0
                )
            );

          summary.governmentObligations.nis =
            roundMoney(
              summary.governmentObligations.nis +
                Number(
                  payroll.nisEmployee || 0
                ) +
                Number(
                  payroll.nisEmployer || 0
                )
            );

          summary.governmentObligations.nht =
            roundMoney(
              summary.governmentObligations.nht +
                Number(
                  payroll.nhtEmployee || 0
                ) +
                Number(
                  payroll.nhtEmployer || 0
                )
            );

          summary.governmentObligations.educationTax =
            roundMoney(
              summary.governmentObligations.educationTax +
                Number(
                  payroll.educationTax || 0
                ) +
                Number(
                  payroll.educationTaxEmployer ||
                    0
                )
            );

          summary.governmentObligations.paye =
            roundMoney(
              summary.governmentObligations.paye +
                Number(
                  payroll.incomeTax || 0
                )
            );

          summary.governmentObligations.heart =
            roundMoney(
              summary.governmentObligations.heart +
                Number(
                  payroll.heartEmployer || 0
                )
            );

          summary.governmentObligations.pension =
            roundMoney(
              summary.governmentObligations.pension +
                Number(
                  payroll.pensionEmployee ||
                    0
                )
            );

          return summary;
        },
        {
          grossPay: 0,
          totalEmployeeDeductions: 0,
          netPayBeforeAdvance: 0,
          advanceRecovery: 0,
          netPay: 0,
          totalEmployerContributions: 0,
          totalPayrollCost: 0,
          governmentObligations: {
            nis: 0,
            nht: 0,
            educationTax: 0,
            paye: 0,
            heart: 0,
            pension: 0,
            total: 0,
          },
        }
      );

    totals.governmentObligations.total =
      roundMoney(
        totals.governmentObligations.nis +
          totals.governmentObligations.nht +
          totals.governmentObligations
            .educationTax +
          totals.governmentObligations.paye +
          totals.governmentObligations.heart +
          totals.governmentObligations.pension
      );

    return res.json({
      success:
        failedRecords.length === 0,
      message:
        failedRecords.length === 0
          ? "Payroll batch preview calculated successfully"
          : "Payroll batch preview completed with validation failures",
      summary: {
        requestedRecords:
          records.length,
        successfulRecords:
          successfulRecords.length,
        failedRecords:
          failedRecords.length,
        totals,
      },
      data: results,
    });
  } catch (error) {
    console.error(
      "Error previewing Payroll batch:",
      error
    );

    return res.status(400).json({
      success: false,
      message:
        error.message ||
        "Could not preview Payroll batch",
    });
  }
};

const createPayrollBatch = async (
  req,
  res
) => {
  try {
    const {
      records = [],
      defaults = {},
    } = req.body;

    validateBatchRequest({
      records,
    });

    const results = [];

    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];

      const body = buildBatchRecordBody({
        defaults,
        record,
      });

      const result =
        await executePayrollController({
          controller: createPayroll,
          req,
          body,
        });

      const succeeded =
        result.statusCode >= 200 &&
        result.statusCode < 300 &&
        result.payload?.success !== false;

      results.push({
        rowNumber: index + 1,
        employeeId:
          body.employeeId || "",
        employeeName:
          result.payload?.data
            ?.employeeName ||
          String(
            record?.employeeName || ""
          ).trim(),
        payrollNumber:
          result.payload?.data
            ?.payrollNumber || "",
        success: succeeded,
        statusCode:
          result.statusCode,
        message:
          result.payload?.message || "",
        data:
          result.payload?.data || null,
      });
    }

    const successfulRecords =
      results.filter(
        (result) => result.success
      );

    const failedRecords =
      results.filter(
        (result) => !result.success
      );

    try {
      if (req.user) {
        await writeAuditLog({
          req,
          action:
            "CREATE_PAYROLL_BATCH",
          module: "Payroll",
          description:
            `Payroll batch completed: ` +
            `${successfulRecords.length} created, ` +
            `${failedRecords.length} failed`,
          targetType:
            "Payroll Batch",
          targetId:
            `PAY-BATCH-${Date.now()}`,
          metadata: {
            requestedRecords:
              records.length,
            successfulRecords:
              successfulRecords.length,
            failedRecords:
              failedRecords.length,
            payPeriod:
              defaults?.payPeriod || "",
            paidFromAccountNumber:
              defaults
                ?.paidFromAccountNumber ||
              "",
            createdPayrollNumbers:
              successfulRecords
                .map(
                  (result) =>
                    result.payrollNumber
                )
                .filter(Boolean),
            failures:
              failedRecords.map(
                (result) => ({
                  employeeId:
                    result.employeeId,
                  message:
                    result.message,
                  statusCode:
                    result.statusCode,
                })
              ),
          },
        });
      }
    } catch (auditError) {
      console.error(
        "Audit log error while recording Payroll batch:",
        auditError
      );
    }

    const responseStatus =
      successfulRecords.length ===
      records.length
        ? 201
        : successfulRecords.length > 0
        ? 207
        : 400;

    return res.status(
      responseStatus
    ).json({
      success:
        failedRecords.length === 0,
      partialSuccess:
        successfulRecords.length > 0 &&
        failedRecords.length > 0,
      message:
        failedRecords.length === 0
          ? `${successfulRecords.length} Payroll records created successfully and are pending approval`
          : successfulRecords.length > 0
          ? `${successfulRecords.length} Payroll records created and ${failedRecords.length} failed`
          : "No Payroll records were created",
      summary: {
        requestedRecords:
          records.length,
        successfulRecords:
          successfulRecords.length,
        failedRecords:
          failedRecords.length,
      },
      data: results,
    });
  } catch (error) {
    console.error(
      "Error creating Payroll batch:",
      error
    );

    return res.status(400).json({
      success: false,
      message:
        error.message ||
        "Could not create Payroll batch",
    });
  }
};

const buildLeaveAssessmentFingerprint =
  (assessment = {}) =>
    JSON.stringify({
      attendancePeriodNumber:
        String(
          assessment
            .attendancePeriodNumber ||
            ""
        ),

      scheduledMinutes:
        Number(
          assessment.scheduledMinutes ||
            0
        ),

      payableLeaveMinutes:
        Number(
          assessment
            .payableLeaveMinutes || 0
        ),

      unpaidLeaveMinutes:
        Number(
          assessment
            .unpaidLeaveMinutes || 0
        ),

      nisCoordinatedLeaveMinutes:
        Number(
          assessment
            .nisCoordinatedLeaveMinutes ||
            0
        ),

      unpaidLeaveDeduction:
        roundMoney(
          assessment
            .unpaidLeaveDeduction || 0
        ),

      adjustedGrossPay:
        roundMoney(
          assessment.adjustedGrossPay ||
            0
        ),

      leaveRequestIds:
        Array.from(
          new Set(
            assessment
              .leaveRequestIds || []
          )
        ).sort(),
    });

const approvePayroll = async (
  req,
  res
) => {
  const session =
    await mongoose.startSession();

    let approvedPayroll = null;
  let approvalBlock = null;
  let historicalApprovalUsed = false;

  let leaveEffectConfirmation = {
    confirmedLeaveRequestIds: [],
    alreadyConfirmedLeaveRequestIds:
      [],
  };

  try {
    await session.withTransaction(
      async () => {
        const { payrollNumber } =
          req.params;

                const approvalNotes = String(
          req.body.approvalNotes || ""
        ).trim();

        const historicalPaymentRequest =
          req.body?.historicalPayment || {};

        const payroll =
          await Payroll.findOne({
            payrollNumber,
          }).session(session);

        if (!payroll) {
          const error = new Error(
            "Payroll record not found"
          );

          error.statusCode = 404;
          throw error;
        }

        if (
          payroll.status !== "Pending"
        ) {
          const error = new Error(
            `Only Pending Payroll can be approved. Current status: ${payroll.status}`
          );

          error.statusCode = 409;
          throw error;
        }

                const reviewCash=await checkCash(payroll,session);
        if(reviewCash&&!reviewCash.funding)cashError("Post the cash to clearing before approval.");
        if(payroll.cashRevision && historicalPaymentRequest.isHistorical) cashError("Review the cash record using regular approval. Historical overrides are unavailable.");
        const approvalActorId = String(req.user?.userId || "").trim();
        const preparerId = String(payroll.createdByUserId || "").trim();
        const isAdmin = req.user?.role === "Admin";

        const denyApproval = (message, statusCode = 409) => {
          const error = new Error(message);
          error.statusCode = statusCode;
          throw error;
        };

        if (!approvalActorId) {
          denyApproval(
            "An identified system user is required to approve payroll.",
            403
          );
        }

        let approvalMethod = "Independent Approval";

        if (!preparerId) {
          if (!isAdmin) {
            denyApproval(
              "This pending payroll predates preparer tracking. " +
              "An Admin must review it and record the basis for approval.",
              403
            );
          }
          approvalMethod = "Legacy Preparer Unverified";
        } else if (preparerId === approvalActorId) {
          if (!isAdmin) {
            denyApproval(
              "You prepared this payroll. A different authorized user must approve it.",
              403
            );
          }
          approvalMethod = "Admin Self-Approval";
        }

        if (
          approvalMethod !== "Independent Approval" &&
          approvalNotes.length < 20
        ) {
          denyApproval(
            "Enter an approval note of at least 20 characters explaining " +
            "what you reviewed and why you are approving this payroll."
          );
        }


        const storedLeaveAssessment =
          payroll
            .leavePayrollAssessment ||
          null;

        /*
         * The original controlled compensation amount is
         * the starting point before unpaid-leave deduction.
         */
        const baseGrossPay =
          roundMoney(
            storedLeaveAssessment
              ?.baseGrossPay ??
              payroll
                .compensationAmount ??
              payroll.grossPay
          );

        /*
         * Reassess using current Payroll Ready attendance
         * and current Approved leave records.
         */
        const latestLeaveAssessment =
          await resolvePayrollLeaveAssessment(
            {
              employeeId:
                payroll.employeeId,

              payPeriod:
                payroll.payPeriod,

              baseGrossPay,

              attendancePeriodNumber:
                storedLeaveAssessment
                  ?.attendancePeriodNumber ||
                payroll
                  .minimumWageAssessment
                  ?.attendancePeriodNumber ||
                "",

              session,
            }
          );

        payroll.leavePayrollAssessment =
          latestLeaveAssessment;

        payroll.markModified(
          "leavePayrollAssessment"
        );

        /*
         * Preserve the latest assessment while leaving the
         * Payroll Pending when treatment is unresolved.
         */
        if (
          latestLeaveAssessment
            .assessmentStatus ===
          "Review Required"
        ) {
          approvalBlock = {
            message:
              latestLeaveAssessment
                .warning ||
              "Leave payroll effects require review before payroll approval.",

            data:
              latestLeaveAssessment,
          };

          await payroll.save({
            session,
          });

          return;
        }

                const expectedGrossPay =
          latestLeaveAssessment
            .assessmentStatus ===
          "Ready"
            ? roundMoney(
                latestLeaveAssessment
                  .adjustedGrossPay
              )
            : baseGrossPay;

        const assessmentChanged =
          Boolean(
            storedLeaveAssessment
          ) &&
          buildLeaveAssessmentFingerprint(
            storedLeaveAssessment
          ) !==
            buildLeaveAssessmentFingerprint(
              latestLeaveAssessment
            );

        /*
         * Standard payroll gross must equal the
         * leave-adjusted controlled compensation.
         *
         * Employer-Assisted Net Pay intentionally
         * grosses up the controlled compensation so
         * the employee receives the requested net
         * amount after deductions. Its final gross
         * must therefore not be compared directly
         * with the underlying base compensation.
         */
        const grossPayMismatch =
          payroll.statutoryTreatment ===
          "Employer-Assisted Net Pay"
            ? false
            : roundMoney(
                payroll.grossPay
              ) !== roundMoney(expectedGrossPay + Number(payroll.bonusTotal || 0));

        /*
         * A genuine attendance or leave change still
         * blocks every statutory treatment. Only the
         * invalid base-gross comparison is skipped
         * for Employer-Assisted Net Pay.
         */
        if (
          grossPayMismatch ||
          assessmentChanged
        ) {
          approvalBlock = {
            message:
              "Approved leave or attendance evidence changed after this Payroll was created. Cancel and recreate the Payroll before approval.",

            data: {
              payrollNumber:
                payroll.payrollNumber,

              statutoryTreatment:
                payroll
                  .statutoryTreatment,

              storedGrossPay:
                roundMoney(
                  payroll.grossPay
                ),

              expectedGrossPay,

              grossPayMismatch,

              assessmentChanged,

              latestLeaveAssessment,
            },
          };

          await payroll.save({
            session,
          });

          return;
        }

        /*
         * H4 must use the same attendance period selected
         * by the H5 leave assessment.
         */
        payroll.minimumWageAssessment =
          await resolvePayrollMinimumWageAssessment(
            {
             session,
              employeeId:
                payroll.employeeId,

              payPeriod:
                payroll.payPeriod,

              assessmentDate:
                payroll.payDate ||
                payroll.payPeriod,

              grossPay:
                payroll.grossPay,

              applicable:
                payroll
                  .minimumWageAssessment
                  ?.applicable !== false,

              workerCategory:
                payroll
                  .minimumWageAssessment
                  ?.workerCategory ||
                "General",

              manualWorkedHours:
                payroll
                  .minimumWageAssessment
                  ?.workedHours || 0,

              attendancePeriodNumber:
                latestLeaveAssessment
                  .attendancePeriodNumber ||
                payroll
                  .minimumWageAssessment
                  ?.attendancePeriodNumber ||
                "",
            }
          );

        payroll.markModified(
          "minimumWageAssessment"
        );

        const wageAssessment =
          payroll
            .minimumWageAssessment ||
          {};

                const minimumWageNotCompliant =
          wageAssessment.applicable !== false &&
          (
            wageAssessment.assessmentStatus !==
              "Compliant" ||
            wageAssessment.compliant !== true ||
            Number(
              wageAssessment.shortfall || 0
            ) > 0
          );

        if (minimumWageNotCompliant) {
          const historicalApprovalRequested =
            historicalPaymentRequest
              .isHistorical === true;

          /*
           * Normal payroll approval remains blocked.
           * Only an administrator may acknowledge a
           * past, already-paid payroll record.
           */
          if (!historicalApprovalRequested) {
            approvalBlock = {
              message:
                wageAssessment.warning ||
                "Payroll cannot be approved until minimum-wage compliance is confirmed.",

              data: {
                payrollNumber:
                  payroll.payrollNumber,

                employeeId:
                  payroll.employeeId,

                employeeName:
                  payroll.employeeName,

                payPeriod:
                  payroll.payPeriod,

                minimumWageAssessment:
                  wageAssessment,

                leavePayrollAssessment:
                  latestLeaveAssessment,
              },
            };

            /*
             * Preserve both current assessments even though
             * normal approval remains blocked.
             */
            await payroll.save({
              session,
            });

            return;
          }

          const isAdministrator =
            String(
              req.user?.role || ""
            )
              .trim()
              .toLowerCase() === "admin";

          if (!isAdministrator) {
            const error = new Error(
              "Only an Admin may approve a historical payroll with an unresolved compliance shortfall."
            );

            error.statusCode = 403;
            throw error;
          }

          const scheduledPaymentDate =
            formatDateForComparison(
              payroll.payDate
            );

          const jamaicaToday =
            getJamaicaToday();

          if (
            !scheduledPaymentDate ||
            scheduledPaymentDate >=
              jamaicaToday
          ) {
            const error = new Error(
              "Historical payroll approval is allowed only for a payment date before today in Jamaica."
            );

            error.statusCode = 409;
            throw error;
          }

          const actualPaymentDate =
            formatDateForComparison(
              historicalPaymentRequest
                .actualPaymentDate
            );

          if (
            !actualPaymentDate ||
            actualPaymentDate >
              jamaicaToday
          ) {
            const error = new Error(
              "Enter a valid historical payment date that is not later than today in Jamaica."
            );

            error.statusCode = 400;
            throw error;
          }

          const historicalReason =
            String(
              historicalPaymentRequest
                .reason || ""
            ).trim();

          if (
            historicalReason.length < 20
          ) {
            const error = new Error(
              "A historical payroll reason of at least 20 characters is required."
            );

            error.statusCode = 400;
            throw error;
          }

          if (
            historicalPaymentRequest
              .unresolvedComplianceAcknowledged !==
            true
          ) {
            const error = new Error(
              "The unresolved minimum-wage compliance shortfall must be explicitly acknowledged."
            );

            error.statusCode = 400;
            throw error;
          }

          payroll.historicalPayment = {
            isHistorical: true,

            actualPaymentDate:
              new Date(
                `${actualPaymentDate}T12:00:00.000Z`
              ),

            reason:
              historicalReason,

            unresolvedComplianceAcknowledged:
              true,

            complianceDisposition:
              "Unresolved Shortfall Acknowledged",

            acknowledgedBy:
              getUserName(req.user),

            acknowledgedAt:
              new Date(),
          };

          payroll.markModified(
            "historicalPayment"
          );

          historicalApprovalUsed = true;
        }

        /*
         * These LeaveRequest changes and the Payroll status
         * change share one MongoDB transaction.
         */
        leaveEffectConfirmation =
          await confirmPayrollLeaveEffects({
            payroll,
            user: req.user,
            session,
          });

        payroll.leavePayrollAssessment = {
          ...latestLeaveAssessment,

          assessmentStatus:
            latestLeaveAssessment
              .assessmentStatus ===
            "Ready"
              ? "Applied"
              : latestLeaveAssessment
                  .assessmentStatus,

          confirmedBy:
            getUserName(req.user),

          confirmedAt:
            new Date(),

          confirmation:
            leaveEffectConfirmation,
        };

        payroll.markModified(
          "leavePayrollAssessment"
        );

        await resolveHeart(payroll,"approve",session);
        payroll.status = "Approved";
                payroll.approvedByUserId = approvalActorId;
        payroll.approvalMethod = approvalMethod;

        payroll.approvedBy =
          getUserName(req.user);

        payroll.approvedAt =
          new Date();

        payroll.approvalNotes =
          approvalNotes;

        await payroll.save({
          session,
        });

        approvedPayroll =
          payroll;
      }
    );

    if (approvalBlock) {
      return res.status(409).json({
        success: false,
        message:
          approvalBlock.message,
        data:
          approvalBlock.data,
      });
    }

    /*
     * Audit is written after the controlled transaction.
     * An audit-service issue must not misreport an already
     * committed Payroll as unapproved.
     */
    try {
      await writeAuditLog({
        req,
                action:
          historicalApprovalUsed
            ? "APPROVE_HISTORICAL_PAYROLL_WITH_SHORTFALL"
            : "APPROVE_PAYROLL",
        module: "Payroll",

        description:
          `Payroll ${approvedPayroll.payrollNumber} approved for ${approvedPayroll.employeeName}`,

        targetType: "Payroll",

        targetId:
          approvedPayroll
            .payrollNumber,

        metadata: {
          employeeId:
            approvedPayroll.employeeId,

          employeeName:
            approvedPayroll.employeeName,

          payPeriod:
            approvedPayroll.payPeriod,

          grossPay:
            approvedPayroll.grossPay,

          netPay:
            approvedPayroll.netPay,

          advanceRecovery:
            approvedPayroll
              .advanceRecovery,

          minimumWageAssessment:
            approvedPayroll
              .minimumWageAssessment,

          leavePayrollAssessment:
            approvedPayroll
              .leavePayrollAssessment,

          leaveEffectConfirmation,

          approvedBy:
            approvedPayroll.approvedBy,
                      createdByUserId: approvedPayroll.createdByUserId || "",
          approvedByUserId: approvedPayroll.approvedByUserId,
          approvalMethod: approvedPayroll.approvalMethod,

                    approvedAt:
            approvedPayroll.approvedAt,

          historicalPayment:
            approvedPayroll
              .historicalPayment,
        },
      });
    } catch (auditError) {
      console.error(
        "Payroll approval audit error:",
        auditError
      );
    }

    return res.json({
      success: true,
            message:
        historicalApprovalUsed
          ? "Historical payroll approved with the unresolved compliance shortfall recorded and acknowledged."
          : "Payroll approved successfully",
      data:
        approvedPayroll,
    });
  } catch (error) {
    console.error(
      "Error approving Payroll:",
      error
    );

    return res
      .status(
        error.statusCode || 500
      )
      .json({
        success: false,

        message:
          error.message ||
          "Could not approve Payroll",

        ...(error.data
          ? {
              data: error.data,
            }
          : {}),
      });
  } finally {
    await session.endSession();
  }
};

const payPayroll = async (req, res) => {
  const JournalEntry = require("../models/JournalEntry");
  const { payrollNumber } = req.params;
  const actor = getUserName(req.user);
  let session;

  const fail = (message, statusCode = 409) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    throw error;
  };

  const cents = (value) => {
    if (
      value == null || value === "" ||
      !Number.isFinite(Number(value)) || Number(value) < 0
    ) {
      fail("Payroll contains a missing, negative or invalid amount.");
    }

    const n = Math.round(Number(value) * 100);
    if (
      !Number.isSafeInteger(n) ||
      Math.abs(Number(value) * 100 - n) > 1e-6
    ) {
      fail("Payroll amounts must be valid to the nearest cent.");
    }
    return n;
  };

  try {
    session = await mongoose.startSession();
    let result;

    await session.withTransaction(async () => {
      const payroll = await Payroll.findOne({ payrollNumber }).session(session);
      if (!payroll) fail("Payroll record not found.", 404);

      // Look across employers deliberately: payrollNumber is globally unique,
      // and an older journal may have no employer attribution.
      const journals = await JournalEntry.find({
        sourceModule: "Payroll",
        reference: payrollNumber,
      }).limit(2).session(session);

      const transactions = await AccountTransaction.find({
        transactionType: "Payroll Payment",
        reference: payrollNumber,
      }).limit(2).session(session);

      if (payroll.status === "Paid") {
        const journal = journals[0];
        const paidRow=payroll.cashRevision ? await PayrollCash.findById(cashKey(payroll.employeeId,payroll.payPeriod)).session(session):null;
        const cleared=paidRow?.funding;
        if(cleared && (paidRow.postedPayroll!==payrollNumber||paidRow.journal!==journal?.entryNumber||
          paidRow.revision!==payroll.cashRevision||cleared.entity!==payroll.entityCode||transactions.length||
          !journal||!fundedLines(journal,CLEAR_CODE,"credit",payroll.netPay)))fail("Review the clearing settlement.");
        const transaction = cleared ? await verifyFunding(paidRow,session) : transactions[0];

        if (
          journals.length !== 1 || (!cleared && transactions.length !== 1) ||
          !payroll.journalEntryNumber || !payroll.entityCode ||
          journal.status !== "Posted" ||
          journal.entityCode !== payroll.entityCode ||
          journal.entryNumber !== payroll.journalEntryNumber ||
          (!cleared && transaction.journalEntryNumber !== journal.entryNumber) ||
          transaction.accountNumber !== payroll.paidFromAccountNumber ||
          cents(transaction.amount) !== cents(payroll.netPay)
        ) {
          fail("Paid payroll does not match its journal and payment. Reconcile it.");
        }

        result = {
          success: true,
          alreadyPosted: true,
          message: "Payroll was already posted. No new payment was recorded.",
          data: payroll,
          journalEntryNumber: journal.entryNumber,
          transactionNumber: transaction.transactionNumber,
        };
        return;
      }

      if (payroll.status !== "Approved") {
        fail(`Only approved payroll can be paid. Current status: ${payroll.status}.`);
      }

      if (journals.length || transactions.length || payroll.journalEntryNumber) {
        fail("A posting already exists for this payroll. Reconcile before retrying.");
      }

      if (payroll.historicalPayment?.isHistorical) {
        fail("This is a previously made payment. Match it to the bank and ledger before posting.");
      }

      if (!payroll.employeeId || !payroll.entityCode) {
        fail("Verify the employee and legal employer before paying.");
      }

      const day = formatDateForComparison(payroll.payDate);
      if (!day || day > getJamaicaToday()) {
        fail("A valid payment date that is not in the future is required.");
      }

      const account = await FinancialAccount.findOne({
        accountNumber: payroll.paidFromAccountNumber,
        status: "Active",
        accountType: { $in: ["Bank", "Cash"] },
      }).session(session);

      if (!account?.linkedChartAccountCode) {
  fail("The payment account is unavailable or has no linked ledger account.");
}

await assertOwner({
  recordType: "FinancialAccount",
  record: account,
  entityCode: payroll.entityCode,
  session,
});

      const recorded = await checkCash(payroll,session);
      if(recorded && (account.currency!=="JMD" || account.accountType!=="Cash" || req.body?.cashRevision!==recorded.revision))
        fail("Confirm the existing cash payment from the updated payroll register.");
      let originalCash=null;
      if(recorded){
        if(!recorded.funding) fail("Post this payment to payroll clearing first.");
        if(recorded.funding.entity!==payroll.entityCode||recorded.funding.code!==account.linkedChartAccountCode||
          req.body?.settleClearing!==true)fail("Review the employer, account and clearing confirmation.");
        originalCash=await verifyFunding(recorded,session);
        const chart=await clearingAccount(session);
        if(!Number.isFinite(chart.currentBalance)||chart.currentBalance<recorded.amount)fail("Insufficient clearing balance. Reconcile before settlement.");
      }
      const net = cents(payroll.netPay);
      if (!net) {
        fail("Zero-cash payroll requires review; do not create a bank payment.");
      }
      if (!recorded && (!Number.isFinite(Number(account.currentBalance)) || Number(account.currentBalance) < net / 100)) {
        fail("The payroll account has insufficient or unverified funds.");
      }

      const allocations = payroll.advanceRecoveries || [];
      const recovery = allocations.reduce((sum, a) => sum + cents(a.amount), 0);

      if (
        recovery !== cents(payroll.advanceRecovery) ||
        cents(payroll.netPayBeforeAdvance) !== net + recovery
      ) {
        fail("Approved net pay and individual advance recoveries do not reconcile.");
      }

      await resolveHeart(payroll,"pay",session);
      const journal = await postPayrollPayment({
        paymentAccount: recorded ? {linkedChartAccountCode:CLEAR_CODE} : account,
        payroll,
        paymentDate: payroll.payDate,
        user: req.user,
        session,
      });

      const applied = await applyEmployeeAdvanceRecoveries({
        allocations,
        employeeId: payroll.employeeId,
        entityCode: payroll.entityCode,
        payrollNumber,
        payPeriod: payroll.payPeriod,
        journalEntryNumber: journal.entryNumber,
        recoveredBy: actor,
        session,
      });

      if(recorded && (!fundedLines(journal,CLEAR_CODE,"credit",recorded.amount) ||
        journal.lines.some(l=>l.accountCode===recorded.funding.code)))fail("Invalid clearing journal.");
      const [transaction] = recorded ? [originalCash] : await AccountTransaction.create([{
        transactionNumber: `TRN-PAY-${payrollNumber}`,
        accountNumber: account.accountNumber,
        accountName: account.accountName,
        linkedChartAccountCode: account.linkedChartAccountCode,
        journalEntryNumber: journal.entryNumber,
        ledgerReference: journal.entryNumber,
        transactionType: "Payroll Payment",
        amount: net / 100,
        reference: payrollNumber,
        notes: `Payroll payment for ${payroll.employeeName} - ${payroll.payPeriod}`,
        transactionDate: payroll.payDate,
      }], { session });

      if(recorded){
        const linked=await PayrollCash.updateOne({_id:recorded._id,revision:recorded.revision,postedPayroll:""},
          {$set:{postedPayroll:payrollNumber,journal:journal.entryNumber,postedAt:new Date()}},{session});
        if(linked.modifiedCount!==1) fail("Another posting has used this cash record.");
      }
      payroll.status = "Paid";
      payroll.journalEntryNumber = journal.entryNumber;
      payroll.paidBy = actor;
      payroll.paidAt = new Date();
      await payroll.save({ session });

      result = {
        success: true,
        alreadyPosted: false,
        message: recorded ? "Payroll settled against clearing. Cash was not reduced again." : "Payroll paid and posted successfully.",
        data: payroll,
        journalEntryNumber: journal.entryNumber,
        transactionNumber: transaction.transactionNumber,
        advanceRecoveries: applied,
      };
    });

    // The journal service also writes its finance audit inside the transaction.
    if (!result.alreadyPosted) {
      try {
        await writeAuditLog({
          req,
          action: "PAY_PAYROLL",
          module: "Payroll",
          description: `Payroll ${payrollNumber} paid and posted by ${actor}.`,
          targetType: "Payroll",
          targetId: payrollNumber,
          journalEntryNumber: result.journalEntryNumber,
          accountNumber: result.data.paidFromAccountNumber,
          metadata: {
            entityCode: result.data.entityCode,
            employeeId: result.data.employeeId,
            payPeriod: result.data.payPeriod,
            grossPay: result.data.grossPay,
            netPay: result.data.netPay,
            totalEmployeeDeductions: result.data.totalDeductions,
            totalEmployerContributions: result.data.totalEmployerContributions,
            totalPayrollCost: result.data.totalPayrollCost,
            advanceRecoveries: result.advanceRecoveries,
            transactionNumber: result.transactionNumber,
          },
        });
      } catch (auditError) {
        console.error("Supplementary payroll audit failed:", auditError);
      }
    }

    return res.json(result);
  } catch (error) {
    console.error("Payroll payment failed:", error);
    const status = error.statusCode || (error.code === 11000 ? 409 : 500);
    return res.status(status).json({
      success: false,
      message: status === 500
        ? "Payment could not be confirmed. Check the payroll record before retrying."
        : error.message,
    });
  } finally {
    if (session) await session.endSession();
  }
};

const cancelPayroll = async (req, res) => {
  const session =
    await mongoose.startSession();

  let cancelledPayroll = null;
  let leaveReversalResult = {
    reversedLeaveRequestIds: [],
    alreadyReversedLeaveRequestIds:
      [],
    notAppliedLeaveRequestIds: [],
  };

  try {
    const { payrollNumber } =
      req.params;

    const cancellationReason =
      String(
        req.body?.reason || ""
      ).trim();

    if (!cancellationReason) {
      return res.status(400).json({
        success: false,
        message:
          "Cancellation reason is required",
      });
    }

    await session.withTransaction(
      async () => {
        const payroll =
          await Payroll.findOne({
            payrollNumber,
          }).session(session);

        if (!payroll) {
          const error = new Error(
            "Payroll record not found"
          );

          error.statusCode = 404;
          throw error;
        }

        /*
         * Paid payroll cannot be cancelled here.
         * A paid and posted payroll requires the
         * separate accounting reversal workflow.
         */
        if (
          ![
            "Pending",
            "Approved",
          ].includes(payroll.status)
        ) {
          const error = new Error(
            "Only Pending or Approved Payroll can be cancelled. Paid payroll requires a controlled accounting reversal."
          );

          error.statusCode = 409;
          error.data = {
            payrollNumber:
              payroll.payrollNumber,
            currentStatus:
              payroll.status,
            allowedStatuses: [
              "Pending",
              "Approved",
            ],
          };

          throw error;
        }

        await resolveHeart(payroll,"cancel",session);
        leaveReversalResult =
          await reversePayrollLeaveEffects({
            payroll,
            user: req.user,
            reversalReason:
              cancellationReason,
            session,
          });

        const leaveEffectWasReversed =
          leaveReversalResult
            .reversedLeaveRequestIds
            .length > 0 ||
          leaveReversalResult
            .alreadyReversedLeaveRequestIds
            .length > 0;

        if (
          payroll.leavePayrollAssessment &&
          leaveEffectWasReversed
        ) {
          payroll.leavePayrollAssessment = {
            ...payroll
              .leavePayrollAssessment,
            payrollEffectStatus:
              "Reversed",
            payrollEffectReversedAt:
              new Date(),
            payrollEffectReversedBy:
              getUserName(req.user),
            payrollEffectReversalReason:
              cancellationReason,
            reversedLeaveRequestIds:
              leaveReversalResult
                .reversedLeaveRequestIds,
            alreadyReversedLeaveRequestIds:
              leaveReversalResult
                .alreadyReversedLeaveRequestIds,
          };
        }

                /*
         * A cancelled Payroll must release any
         * attendance period locked specifically to
         * that Payroll. Otherwise the employee is
         * permanently blocked from recreating the
         * payroll for the same period.
         */
        const linkedAttendancePeriod =
          await AttendancePeriod.findOne({
            employeeId:
              payroll.employeeId,

            periodKey:
              payroll.payPeriod,

            payrollNumber:
              payroll.payrollNumber,

            status: "Locked",
          }).session(session);

        if (linkedAttendancePeriod) {
          const attendancePreviousStatus =
            linkedAttendancePeriod.status;

          linkedAttendancePeriod.status =
            "Payroll Ready";

          linkedAttendancePeriod.payrollNumber =
            "";

          linkedAttendancePeriod.lockedBy =
            "";

          linkedAttendancePeriod.lockedAt =
            null;

          linkedAttendancePeriod.updatedBy =
            getUserName(req.user);

          linkedAttendancePeriod
            .workflowHistory.push({
              fromStatus:
                attendancePreviousStatus,

              toStatus:
                "Payroll Ready",

              action:
                "Attendance released from cancelled payroll",

              notes:
                `Payroll ${payroll.payrollNumber} was cancelled. ` +
                `Attendance was returned to Payroll Ready. ` +
                `Reason: ${cancellationReason}`,

              performedBy:
                getUserName(req.user),

              performedAt:
                new Date(),
            });

          await linkedAttendancePeriod.save({
            session,
          });
        }

        payroll.status = "Cancelled";

        payroll.cancelledBy =
          getUserName(req.user);

        payroll.cancelledAt =
          new Date();

        payroll.cancellationReason =
          cancellationReason;

        await payroll.save({
          session,
        });

        cancelledPayroll = payroll;
      }
    );

    /*
     * The database transaction is already
     * committed here. Audit failure must not
     * incorrectly report cancellation failure.
     */
    try {
      await writeAuditLog({
        req,
        action: "CANCEL_PAYROLL",
        module: "Payroll",
        description:
          `Payroll ${cancelledPayroll.payrollNumber} cancelled`,
        targetType: "Payroll",
        targetId:
          cancelledPayroll.payrollNumber,
        metadata: {
          employeeId:
            cancelledPayroll.employeeId,
          employeeName:
            cancelledPayroll.employeeName,
          payPeriod:
            cancelledPayroll.payPeriod,
          previousAllowedStatuses: [
            "Pending",
            "Approved",
          ],
          finalStatus:
            cancelledPayroll.status,
          cancelledBy:
            cancelledPayroll.cancelledBy,
          cancelledAt:
            cancelledPayroll.cancelledAt,
          reason:
            cancelledPayroll
              .cancellationReason,
          leaveReversalResult,
        },
      });
    } catch (auditError) {
      console.error(
        "Payroll cancellation audit error:",
        auditError
      );
    }

    return res.json({
      success: true,
      message:
        "Payroll cancelled successfully",
      data: cancelledPayroll,
      leaveReversal:
        leaveReversalResult,
    });
  } catch (error) {
    console.error(
      "Error cancelling Payroll:",
      error
    );

    return res
      .status(
        error.statusCode || 500
      )
      .json({
        success: false,
        message:
          error.message ||
          "Could not cancel Payroll",
        ...(error.data
          ? {
              data: error.data,
            }
          : {}),
      });
  } finally {
    await session.endSession();
  }
};

// Each revision has one immutable funding reference and one eventual settlement.
const CLEAR_CODE = "1198";
const CLEAR_NAME = "Early payroll clearing";
const ChartCash = require("../models/ChartOfAccount");
const CashJournal = require("../models/JournalEntry");
async function clearingAccount(session,create=false) {
  const query={accountCode:CLEAR_CODE};
  if(await FinancialAccount.findOne({linkedChartAccountCode:CLEAR_CODE}).session(session))
    cashError("1198 is linked to a financial account. Stop and review.");
  let chart=await ChartCash.findOne(query).session(session);
  if(!chart && create) {
    [chart]=await ChartCash.create([{...query,accountName:CLEAR_NAME,accountCategory:"Asset",accountType:"Current Asset",
      normalBalance:"Debit",isSystemAccount:true,allowManualEntries:false,status:"Active"}],{session});
  }
  if(!chart||chart.accountName!==CLEAR_NAME||chart.accountCategory!=="Asset"||chart.normalBalance!=="Debit"||
    chart.status!=="Active"||!chart.isSystemAccount||chart.allowManualEntries)
    cashError("Chart code 1198 is unavailable for payroll clearing. Review before posting.");
  return chart;
}
const cashRef=r=>"EPC-"+r.revision;
const fundedLines=(j,code,side,amount)=>j.lines.filter(l=>l.accountCode===code).length===1 &&
  j.lines.some(l=>l.accountCode===code && Number(l[side])===amount && !Number(l[side==="debit"?"credit":"debit"]));
async function verifyFunding(row,session) {
  const ref=cashRef(row);
  const journals=await CashJournal.find({reference:ref}).limit(2).session(session);
  const txs=await AccountTransaction.find({reference:ref}).limit(2).session(session);
  const j=journals[0],t=txs[0],f=row.funding;
  if(!f || journals.length!==1||txs.length!==1||j.status!=="Posted"||j.sourceModule!=="Payroll"||
    j.entryNumber!==f.journal||j.entityCode!==f.entity||j.lines.length!==2||
    !fundedLines(j,CLEAR_CODE,"debit",row.amount)||!fundedLines(j,f.code,"credit",row.amount)||
    t.isReversed||t.transactionNumber!==f.transaction||t.transactionType!=="Payroll Payment"||t.journalEntryNumber!==j.entryNumber||
    t.accountNumber!==row.account||t.linkedChartAccountCode!==f.code||t.amount!==row.amount||
    formatDateForComparison(t.transactionDate)!==row.day||formatDateForComparison(j.entryDate)!==row.day)
    cashError("Original payroll cash transaction and journal must match before settlement.");
  return t;
}
async function fundCash(b,user){
  if(b.confirmed!==true||![b.employeeId,b.period,b.revision,b.account,b.day].every(x=>typeof x==="string"&&x))
    cashError("Confirm the individual cash record first.");
  const session=await mongoose.startSession();
  try {
    return await session.withTransaction(async()=>{
      const row=await PayrollCash.findById(cashKey(b.employeeId,b.period)).session(session);
      if(!row||row.revision!==b.revision||row.account!==b.account||row.day!==b.day||
        cashCents(row.amount)!==cashCents(b.amount))cashError("Entry changed. Refresh the register.");
      if(row.funding){
        await verifyFunding(row,session);
        return {message:"Already posted to clearing. No additional withdrawal."};
      }
      if(row.postedPayroll) cashError("Already reconciled.");
      validateCash({employeeId:row.employeeId,period:row.period,day:row.day,account:row.account,
        evidence:row.evidence,amount:row.amount,confirmed:true},getJamaicaToday());
      const existing=await Payroll.find({employeeId:row.employeeId,payPeriod:row.period,
        status:{$nin:["Reversed","Cancelled"]}}).limit(2).session(session);
      if(existing.length>1||existing.some(p=>!["Pending","Approved"].includes(p.status)||p.journalEntryNumber||p.historicalPayment?.isHistorical))
        cashError("Review existing payroll postings before funding.");
      if(existing.length)matchCash(row,existing[0]);
      const reference=cashRef(row);
      if(await CashJournal.findOne({reference}).session(session)||await AccountTransaction.findOne({reference}).session(session))
        cashError("An existing transaction needs reconciliation.");
      const context=await require("../services/operatingEntityService").operatingEntity(row.day,session);
      if(!context?.entityCode||existing.some(p=>p.entityCode!==context.entityCode))cashError("Check payroll employer.");
      const account=await FinancialAccount.findOne({accountNumber:row.account,status:"Active",currency:"JMD",accountType:"Cash"}).session(session);
      const code=account?.linkedChartAccountCode;
      if(!code||["1000","1020",CLEAR_CODE].includes(code))cashError("Use a verified active petty cash account.");
      await assertOwner({recordType:"FinancialAccount",record:account,entityCode:context.entityCode,session});
      const cash=await ChartCash.findOne({accountCode:code,status:"Active"}).session(session);
      if(!cash||cash.normalBalance!=="Debit"||cash.accountCategory!=="Asset"||
        !Number.isFinite(account.currentBalance)||account.currentBalance!==cash.currentBalance||cash.currentBalance<row.amount||
        await FinancialAccount.countDocuments({linkedChartAccountCode:code}).session(session)!==1)
        cashError("Check the cash ledger link, balance and available funds.");
      await clearingAccount(session,true);
      const date=new Date(row.day+"T12:00:00Z"), actor=getUserName(user);
      const memo="Cash already given · "+row.employeeId+" · "+row.period;
      const j=await require("../services/accountingEngine/journalService").postJournalEntry({
        session,entryDate:row.day,entityCode:context.entityCode,entityId:context.entityId,entitySnapshot:context.entitySnapshot,
        reportingPeriodKey:row.period,reference,sourceModule:"Payroll",createdBy:actor,memo,
        lines:[{accountCode:CLEAR_CODE,debit:row.amount,credit:0,description:memo},
               {accountCode:code,debit:0,credit:row.amount,description:memo}]
      });
      const updated=await FinancialAccount.findById(account._id).session(session);
      if(updated?.currentBalance!==roundMoney(account.currentBalance-row.amount))cashError("Cash balance verification failed.");
      const [t]=await AccountTransaction.create([{transactionNumber:"TRN-"+reference,
        accountNumber:account.accountNumber,accountName:account.accountName,linkedChartAccountCode:code,
        journalEntryNumber:j.entryNumber,ledgerReference:j.entryNumber,transactionType:"Payroll Payment",
        amount:row.amount,reference,notes:memo,transactionDate:date}],{session});
      const funding={journal:j.entryNumber,transaction:t.transactionNumber,entity:context.entityCode,code,actor,at:new Date()};
      const result=await PayrollCash.updateOne({_id:row._id,revision:row.revision,postedPayroll:"",funding:{$exists:false}},
        {$set:{funding}},{session});
      if(result.modifiedCount!==1)cashError("Cash record changed. Refresh before retrying.");
      await verifyFunding({...row.toObject(),funding},session);
      return {message:"Cash posted once to 1198. Awaiting payroll settlement. Journal "+j.entryNumber};
    });
  } finally {await session.endSession()}
}

const cashSchema = new mongoose.Schema({
  funding: {type:mongoose.Schema.Types.Mixed,default:undefined},
  _id: String, employeeId: String, employeeName: String, period: String,
  account: String, accountName: String, amount: Number, day: String,
  evidence: String, actor: String, revision: String, postedPayroll: String,
  journal: String, postedAt: Date, corrections: [mongoose.Schema.Types.Mixed]
}, {timestamps:true, versionKey:false});
const PayrollCash = mongoose.models.PayrollCash || mongoose.model("PayrollCash",cashSchema);
const cashKey = (id,period) => JSON.stringify([String(id),String(period)]);
const cashError = message => { throw Object.assign(new Error(message),{statusCode:409}); };
const cashCents = value => {
  if (!["number","string"].includes(typeof value) || !/^[0-9]{1,9}([.][0-9]{1,2})?$/.test(String(value)) || !(Number(value)>0))
    cashError("Enter the exact positive cash amount to two decimal places.");
  return Math.round(Number(value)*100);
};
function validateCash(b,today) {
  if (![b.employeeId,b.period,b.day,b.account,b.evidence].every(x=>typeof x==="string"&&x.trim()&&x.length<=250)
    || !/^\d{4}-(0[1-9]|1[0-2])$/.test(b.period) || !/^\d{4}-\d\d-\d\d$/.test(b.day)
    || b.day.slice(0,7)!==b.period || formatDateForComparison(b.day)!==b.day || b.day>today)
    cashError("Use an actual date within the pay month, an employee, cash account and evidence reference.");
  if (b.confirmed!==true || b.evidence.trim().length<6) cashError("Confirm the unposted payment and give its supporting details.");
  return cashCents(b.amount)/100;
}
const registerCash = async (req,res) => {
  try {
    if(req.user?.role!=="Admin") return res.status(403).json({message:"Administrator required."});
    if(req.method==="GET") return res.json({data:await PayrollCash.find({postedPayroll:""}).sort({day:-1}).lean()});
    const b=req.body;
    if(b.action==="fund")return res.json(await fundCash(b,req.user));
    const amount=validateCash(b,getJamaicaToday());
    const key=cashKey(b.employeeId,b.period);
    const [employee,account,existing,prior]=await Promise.all([
      HREmployee.findOne({employeeId:b.employeeId,employmentStatus:"Active",payrollEnabled:{$ne:false}}),
      FinancialAccount.findOne({accountNumber:b.account,status:"Active",accountType:"Cash",currency:"JMD"}),
      Payroll.findOne({employeeId:b.employeeId,payPeriod:b.period,status:{$nin:["Reversed","Cancelled"]}}),
      PayrollCash.findById(key).lean()
    ]);
    if (!employee || !account?.linkedChartAccountCode) cashError("Check employee and linked active JMD cash account.");
    if(prior?.funding)cashError("A posted cash entry cannot be edited.");
    if (existing || prior?.postedPayroll) cashError("Payroll already exists. Review the payroll register.");
    const fields={employeeId:b.employeeId, employeeName:employee.fullName, period:b.period, day:b.day,
      account:b.account, accountName:account.accountName, amount, evidence:b.evidence.trim(),
      actor:String(req.user.userId||getUserName(req.user)), revision:require("crypto").randomUUID(),postedPayroll:""};
    if(prior){
      if(prior.revision!==b.revision || typeof b.correction!=="string" || b.correction.trim().length<6 || b.correction.length>250)
        cashError("Already recorded. Refresh the list before correcting an entry.");
      const {corrections,...snapshot}=prior;
      const updated=await PayrollCash.updateOne({_id:key,revision:prior.revision,postedPayroll:"",funding:{$exists:false}},
        {$set:fields,$push:{corrections:{snapshot,reason:b.correction.trim(),at:new Date(),by:fields.actor}}});
      if(updated.modifiedCount!==1) cashError("Entry changed. Refresh before continuing.");
    }else{
      if(b.revision) cashError("Employee or period changed. Reload the record.");
      await PayrollCash.create({_id:key,...fields});
    }
    return res.json({message:"Cash documented. The ledger has not changed."});
  } catch(e){return res.status(e.statusCode||409).json({message:e.statusCode?e.message:"Could not record cash. Refresh and check for an existing entry."});}
};
function matchCash(row,p) {
  if(!row && !p.cashRevision) return;
  if(!row || row.postedPayroll || row.revision!==p.cashRevision || row.employeeId!==p.employeeId ||
    row.period!==p.payPeriod || row.day!==formatDateForComparison(p.payDate) ||
    row.account!==p.paidFromAccountNumber || cashCents(row.amount)!==cashCents(p.netPay))
    cashError("Cash record changed or differs from payroll. Check actual date, account and final take-home. Rebuild any stale pending payroll.");
}
async function checkCash(p,session){
  if (!p.employeeId) return;
  const row=await PayrollCash.findById(cashKey(p.employeeId,p.payPeriod)).session(session);
  matchCash(row,p);
  return row;
}

module.exports = {
  registerCash,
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
};