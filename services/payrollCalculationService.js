const PayrollStatutoryRule = require("../models/PayrollStatutoryRule");

const roundMoney = (value) =>
  Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

const DEFAULT_SOURCE_URLS = [
  "https://mlss.gov.jm/departments/national-insurance-scheme/",
  "https://www.nht.gov.jm/employer-contribution",
  "https://www.heart-nsta.org/contributions/",
  "https://jis.gov.jm/increase-in-income-tax-threshold-now-in-effect/",
];

const DEFAULT_RULES = [
  {
    ruleCode: "JM-2026-JAN-MAR",
    countryCode: "JM",
    name: "Jamaica Payroll Rules - January to March 2026",
    effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
    effectiveTo: new Date("2026-03-31T23:59:59.999Z"),
    employeeRates: { nis: 0.03, nht: 0.02, educationTax: 0.0225 },
    employerRates: { nis: 0.03, nht: 0.03, educationTax: 0.035, heart: 0.03 },
    nisAnnualWageCeiling: 5000000,
    payeThresholds: {
      annual: 1799376,
      monthly: 149948,
      fortnightly: 69307.26,
      weekly: 34603,
    },
    payeRates: {
      standard: 0.25,
      upper: 0.3,
      upperBandAnnualIncome: 6000000,
    },
    calculationSettings: {
      deductNisFromStatutoryIncome: true,
      deductApprovedPensionFromStatutoryIncome: true,
      educationTaxUsesStatutoryIncome: true,
      nhtUsesGrossPay: true,
      heartUsesGrossPay: true,
    },
    sourceNotes:
      "2026 pre-April PAYE threshold with current Jamaican statutory contribution rates.",
    sourceUrls: DEFAULT_SOURCE_URLS,
    status: "Active",
  },
  {
    ruleCode: "JM-2026-APR-DEC",
    countryCode: "JM",
    name: "Jamaica Payroll Rules - April to December 2026",
    effectiveFrom: new Date("2026-04-01T00:00:00.000Z"),
    effectiveTo: new Date("2026-12-31T23:59:59.999Z"),
    employeeRates: { nis: 0.03, nht: 0.02, educationTax: 0.0225 },
    employerRates: { nis: 0.03, nht: 0.03, educationTax: 0.035, heart: 0.03 },
    nisAnnualWageCeiling: 5000000,
    payeThresholds: {
      annual: 1902360,
      monthly: 158530,
      fortnightly: 73234.9,
      weekly: 36583.85,
    },
    payeRates: {
      standard: 0.25,
      upper: 0.3,
      upperBandAnnualIncome: 6000000,
    },
    calculationSettings: {
      deductNisFromStatutoryIncome: true,
      deductApprovedPensionFromStatutoryIncome: true,
      educationTaxUsesStatutoryIncome: true,
      nhtUsesGrossPay: true,
      heartUsesGrossPay: true,
    },
    sourceNotes:
      "PAYE threshold effective April 1, 2026. Full calendar-year blended threshold is JMD 1,876,614.",
    sourceUrls: DEFAULT_SOURCE_URLS,
    status: "Active",
  },
];

const ensureDefaultPayrollRules = async () => {
  for (const rule of DEFAULT_RULES) {
    await PayrollStatutoryRule.findOneAndUpdate(
      { ruleCode: rule.ruleCode },
      { $setOnInsert: rule },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  }
};

const normalizePayrollDate = (value) => {
  if (!value) return new Date();

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error("A valid payroll date or pay period is required.");
    }
    return value;
  }

  const text = String(value).trim();
  const normalized = /^\d{4}-\d{2}$/.test(text) ? `${text}-01` : text;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(normalized)
    ? new Date(`${normalized}T12:00:00.000Z`)
    : new Date(normalized);

  if (Number.isNaN(date.getTime())) {
    throw new Error("A valid payroll date or pay period is required.");
  }

  return date;
};

const getStatutoryRuleForDate = async (dateValue) => {
  await ensureDefaultPayrollRules();
  const payrollDate = normalizePayrollDate(dateValue);

  const matches = await PayrollStatutoryRule.find({
    countryCode: "JM",
    status: "Active",
    effectiveFrom: { $lte: payrollDate },
    $or: [{ effectiveTo: null }, { effectiveTo: { $gte: payrollDate } }],
  }).limit(2);
  if (matches.length > 1) throw new Error("Multiple active Jamaican payroll rules cover this pay date. Resolve the overlap before calculating payroll.");
  const rule = matches[0];

  if (!rule) {
    throw new Error(
      `No active Jamaican Payroll statutory rule exists for ${payrollDate
        .toISOString()
        .slice(0, 10)}.`
    );
  }

  return rule;
};

const getFrequencySettings = (rule, payFrequency) => {
  const frequency = String(payFrequency || "Monthly").toLowerCase();

  if (frequency === "weekly") {
    return { divisor: 52, threshold: rule.payeThresholds.weekly };
  }

  if (frequency === "fortnightly" || frequency === "biweekly") {
    return { divisor: 26, threshold: rule.payeThresholds.fortnightly };
  }

  if (frequency === "semi-monthly") {
    return { divisor: 24, threshold: rule.payeThresholds.annual / 24 };
  }

  if (frequency === "annual") {
    return { divisor: 1, threshold: rule.payeThresholds.annual };
  }

  return { divisor: 12, threshold: rule.payeThresholds.monthly };
};

const calculatePaye = ({
  statutoryIncome,
  threshold,
  upperBandPeriodicIncome,
  standardRate,
  upperRate,
}) => {
  const chargeableIncome = Math.max(
    0,
    roundMoney(statutoryIncome - Number(threshold || 0))
  );

  const standardBandCapacity = Math.max(
    0,
    roundMoney(upperBandPeriodicIncome - Number(threshold || 0))
  );
  const standardBandIncome = Math.min(chargeableIncome, standardBandCapacity);
  const upperBandIncome = Math.max(
    0,
    roundMoney(chargeableIncome - standardBandIncome)
  );

  return {
    chargeableIncome,
    standardBandIncome,
    upperBandIncome,
    incomeTax: roundMoney(
      standardBandIncome * standardRate + upperBandIncome * upperRate
    ),
  };
};

const calculateJamaicanPayroll = async ({
  grossPay,
  pensionEmployee = 0,
  payPeriod,
  payDate,
  payFrequency = "Monthly",
  priorYtdNisInsurablePay = 0,
}) => {
  const gross = roundMoney(grossPay);
  const pension = Math.max(0, roundMoney(pensionEmployee));

  if (gross <= 0) {
    throw new Error("Gross pay must be greater than zero.");
  }

  if (pension > gross) {
    throw new Error("Employee pension cannot exceed gross pay.");
  }

  const payrollDate = normalizePayrollDate(payDate || payPeriod);
  const monthly2027=heartMonth({payDate:payrollDate,payPeriod:payPeriod||payrollDate.toISOString().slice(0,7),payFrequency});
  const rule = await getStatutoryRuleForDate(payrollDate);
  const frequency =
  getFrequencySettings(
    rule,
    payFrequency
  );

const nisAnnualWageCeiling =
  roundMoney(
    rule.nisAnnualWageCeiling
  );

const priorYtdInsurablePay =
  Math.max(
    0,
    Math.min(
      nisAnnualWageCeiling,
      roundMoney(
        priorYtdNisInsurablePay
      )
    )
  );

const remainingAnnualNisCeiling =
  Math.max(
    0,
    roundMoney(
      nisAnnualWageCeiling -
        priorYtdInsurablePay
    )
  );

const nisPeriodicCeiling =
  roundMoney(
    nisAnnualWageCeiling /
      frequency.divisor
  );

const nisInsurablePay =
  Math.min(
    gross,
    nisPeriodicCeiling,
    remainingAnnualNisCeiling
  );

const ytdNisInsurablePay =
  roundMoney(
    priorYtdInsurablePay +
      nisInsurablePay
  );

const nisEmployee =
  roundMoney(
    nisInsurablePay *
      rule.employeeRates.nis
  );

const nisEmployer =
  roundMoney(
    nisInsurablePay *
      rule.employerRates.nis
  );

  const statutoryIncome = Math.max(
    0,
    roundMoney(
      gross -
        (rule.calculationSettings.deductNisFromStatutoryIncome
          ? nisEmployee
          : 0) -
        (rule.calculationSettings.deductApprovedPensionFromStatutoryIncome
          ? pension
          : 0)
    )
  );

  const educationTaxBase = rule.calculationSettings
    .educationTaxUsesStatutoryIncome
    ? statutoryIncome
    : gross;
  const nhtBase = rule.calculationSettings.nhtUsesGrossPay
    ? gross
    : statutoryIncome;
  const heartBase = rule.calculationSettings.heartUsesGrossPay
    ? gross
    : statutoryIncome;

  const nhtEmployee = roundMoney(nhtBase * rule.employeeRates.nht);
  const educationTaxEmployee = roundMoney(
    educationTaxBase * rule.employeeRates.educationTax
  );
  const nhtEmployer = roundMoney(nhtBase * rule.employerRates.nht);
  const educationTaxEmployer = roundMoney(
    educationTaxBase * rule.employerRates.educationTax
  );
  // 2027 initial estimate only. Controller resolves the full month before display or save.
  const heartEmployer = monthly2027 ? jmHeart(heartCents(gross))/100 : roundMoney(heartBase * rule.employerRates.heart);

  const paye = calculatePaye({
    statutoryIncome,
    threshold: frequency.threshold,
    upperBandPeriodicIncome:
      rule.payeRates.upperBandAnnualIncome / frequency.divisor,
    standardRate: rule.payeRates.standard,
    upperRate: rule.payeRates.upper,
  });

  const totalEmployeeDeductions = roundMoney(
    nisEmployee +
      nhtEmployee +
      educationTaxEmployee +
      paye.incomeTax +
      pension
  );
  const totalEmployerContributions = roundMoney(
    nisEmployer + nhtEmployer + educationTaxEmployer + heartEmployer
  );

  if (totalEmployeeDeductions > gross) {
    throw new Error("Employee deductions cannot exceed gross pay.");
  }

  return {
    grossPay: gross,
    payFrequency,
    statutoryIncome,
    chargeableIncome: paye.chargeableIncome,
    nisInsurablePay,
    priorYtdNisInsurablePay:
      priorYtdInsurablePay,
    remainingAnnualNisCeiling,
    ytdNisInsurablePay,
    nisEmployee,
    nhtEmployee,
    educationTax: educationTaxEmployee,
    incomeTax: paye.incomeTax,
    pensionEmployee: pension,
    totalEmployeeDeductions,
    totalDeductions: totalEmployeeDeductions,
    netPay: roundMoney(gross - totalEmployeeDeductions),
    nisEmployer,
    nhtEmployer,
    educationTaxEmployer,
    heartEmployer,
    totalEmployerContributions,
    totalPayrollCost: roundMoney(gross + totalEmployerContributions),
    statutoryRuleId: rule._id,
    statutoryRuleCode: rule.ruleCode,
    statutoryRuleEffectiveFrom: rule.effectiveFrom,
    statutoryRuleSnapshot: {
      ruleCode: rule.ruleCode,
      name: rule.name,
      effectiveFrom: rule.effectiveFrom,
      effectiveTo: rule.effectiveTo,
      employeeRates: JSON.parse(JSON.stringify(rule.employeeRates)),
      employerRates: JSON.parse(JSON.stringify(rule.employerRates)),
      nisAnnualWageCeiling: rule.nisAnnualWageCeiling,
      priorYtdNisInsurablePay:
        priorYtdInsurablePay,
      currentNisInsurablePay:
        nisInsurablePay,
      remainingAnnualNisCeilingBeforePayroll:
        remainingAnnualNisCeiling,
      ytdNisInsurablePayAfterPayroll:
        ytdNisInsurablePay,
      payeThresholds: JSON.parse(JSON.stringify(rule.payeThresholds)),
      payeRates: JSON.parse(JSON.stringify(rule.payeRates)),
      calculationSettings: JSON.parse(
        JSON.stringify(rule.calculationSettings)
      ),
    },
  };
};


// JM 2027 monthly payroll. Calculate in cents and round once per employer.
function heartGuard(ok,message){
  if(!ok)throw Object.assign(new Error(message),{statusCode:409});
}
function heartCents(n){
  const c=Math.round(n*100);
  heartGuard(Number.isFinite(n)&&n>=0&&Number.isSafeInteger(c)&&Math.abs(n*100-c)<0.0001,"Check payroll amounts before calculating HEART.");
  return c;
}
function jmHeart(c){
  heartGuard(Number.isSafeInteger(c)&&c>=0,"Invalid monthly pay.");
  return c>1444400?Number((BigInt(c)*3n+50n)/100n):0;
}
function heartMonth(p){
  const date=normalizePayrollDate(p.payDate||p.payPeriod).toISOString().slice(0,10);
  if(!date.startsWith("2027-")&&!String(p.payPeriod).startsWith("2027-"))return null;
  heartGuard(date.slice(0,7)===p.payPeriod,"Review payroll with a payment outside its pay month separately.");
  heartGuard(String(p.payFrequency).toLowerCase()==="monthly","2027 rules are configured only for monthly payroll.");
  if(p.historicalPayment?.isHistorical){
    heartGuard(p.historicalPayment.actualPaymentDate&&new Date(p.historicalPayment.actualPaymentDate).toISOString().slice(0,7)===p.payPeriod,"Review the actual payment month before historical approval.");
  }
  return date;
}
function heartPlan(rows,p,mode){
  const list=[...rows].sort((a,b)=>a.statutoryRuleSnapshot?.monthlyHeart?.position-b.statutoryRuleSnapshot?.monthlyHeart?.position);
  let prior=0,paidPrefix=true;
  for(const [i,r] of list.entries()){
    const mark=r.statutoryRuleSnapshot?.monthlyHeart;
    heartGuard(mark?.position===i+1&&mark.month===p.payPeriod&&heartMonth(r)&&r.payPeriod===p.payPeriod,"Review prior HEART allocation or payment month.");
    const after=prior+heartCents(r.grossPay);
    heartGuard(mark.priorGrossCents===prior&&heartCents(r.heartEmployer)===jmHeart(after)-jmHeart(prior),"Prior monthly HEART does not reconcile.");
    if(r.status==="Approved")paidPrefix=false;
    if(r.status==="Paid")heartGuard(paidPrefix,"Review out-of-order payroll settlement.");
    prior=after;
  }
  if(mode==="pay"||mode==="cancel"){
    const target=mode==="pay"?list.find(x=>x.status==="Approved"):list.at(-1);
    heartGuard(target&&target.payrollNumber===p.payrollNumber,mode==="pay"?
      "Settle approved payroll in approval order. Next: "+(target?.payrollNumber||"review required"):
      "Cancel approved records in reverse approval order. Review "+(target?.payrollNumber||"the month")+" first.");
    return;
  }
  const after=prior+heartCents(p.grossPay);
  const amount=jmHeart(after)-jmHeart(prior);
  const employer=heartCents(p.nisEmployer)+heartCents(p.nhtEmployer)+heartCents(p.educationTaxEmployer)+amount;
  p.heartEmployer=amount/100;
  p.totalEmployerContributions=employer/100;
  p.totalPayrollCost=(heartCents(p.grossPay)+employer)/100;
  p.statutoryRuleSnapshot={...p.statutoryRuleSnapshot,monthlyHeart:{
    position:list.length+1,month:p.payPeriod,priorGrossCents:prior,totalGrossCents:after,
    employerTotalCents:jmHeart(after),allocationCents:amount,provisional:mode==="preview"
  }};
  p.markModified?.("statutoryRuleSnapshot");
}
async function resolveHeart(p,mode,session=null){
  if(mode==="cancel"&&p.status!=="Approved")return;
  const day=heartMonth(p);
  if(!day)return;
  heartGuard(mode==="preview"||session?.inTransaction(),"A payroll transaction is required.");
  // operatingEntity takes the same transactional write lock used for employer changes.
  const {operatingEntity}=require("./operatingEntityService");
  const entity=await operatingEntity(day,session);
  if(mode!=="preview")heartGuard(p.entityCode===entity.entityCode&&String(p.entityId)===String(entity.entityId),"Verify the payroll employer.");
  if(mode!=="cancel"){
    heartGuard(p.applyEmployerStatutoryContributions!==false&&p.statutoryTreatment!=="Documented Exemption","2027 documented exemptions require separate employer eligibility review.");
    const active=await PayrollStatutoryRule.find({countryCode:"JM",status:"Active",effectiveFrom:{$lte:new Date(day+"T12:00:00Z")},$or:[{effectiveTo:null},{effectiveTo:{$gte:new Date(day+"T12:00:00Z")}}]}).session(session).lean();
    const r=active[0],s=p.statutoryRuleSnapshot;
    heartGuard(active.length===1&&r.ruleCode===p.statutoryRuleCode&&String(r._id)===String(p.statutoryRuleId)&&r.employerRates.heart===0.03&&s?.employerRates?.heart===0.03&&r.payeThresholds.monthly===s.payeThresholds.monthly,"Review active 2027 payroll rule and saved calculation.");
  }
  const start=new Date(p.payPeriod+"-01T00:00:00Z"),end=new Date(start);
  end.setUTCMonth(end.getUTCMonth()+1);
  const rows=await require("../models/Payroll").find({status:{$in:["Approved","Paid"]},$or:[{payPeriod:p.payPeriod},{payDate:{$gte:start,$lt:end}}]}).session(session).lean();
  for(const row of rows)heartGuard(row.entityCode===entity.entityCode&&String(row.entityId)===String(entity.entityId),"Review mixed or missing employers in this payroll month.");
  heartPlan(rows,p,mode);
}

module.exports = {
  resolveHeart, heartPlan, jmHeart,
  calculateJamaicanPayroll,
  ensureDefaultPayrollRules,
  getStatutoryRuleForDate,
  normalizePayrollDate,
  roundMoney,
};