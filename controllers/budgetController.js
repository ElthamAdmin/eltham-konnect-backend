const crypto = require("crypto");

const Budget = require("../models/Budget");
const ChartOfAccount = require("../models/ChartOfAccount");

const T = require("../services/taxControl");
const S = require("../services/taxScopeService");

const {
  getBudgetRange,
  evaluateBudget,
  markOverlaps,
} = require("../services/budgetEngine");

const handle = (work) => async (req, res) => {
  res.set("Cache-Control", "no-store");

  try {
    await work(req, res);
  } catch (error) {
    console.error("Budgeting:", error);

    const status =
      error.statusCode ||
      (error.name === "ValidationError" ? 400 : 500);

    res.status(status).json({
      success: false,
      message:
        status === 500
          ? "Could not complete the budget operation."
          : error.message,
    });
  }
};

const getBudgets = handle(async (req, res) => {
  const unassigned = req.query.unassigned === "true";

  const entityCode = unassigned
    ? ""
    : T.text(
        req.query.entityCode,
        "Business entity"
      ).toUpperCase();

  const scope = {
    budgetYear: Number(req.query.budgetYear),
    budgetMonth: Number(req.query.budgetMonth),
    frequency: T.text(
      req.query.frequency || "Monthly",
      "Frequency"
    ),
  };

  getBudgetRange(scope);

  const query = {
    ...scope,

    ...(unassigned
      ? {
          $or: [
            { entityCode: "" },
            { entityCode: null },
          ],
        }
      : { entityCode }),
  };

  const budgets = await Budget.find(query)
    .sort({ budgetType: 1, category: 1, budgetName: 1 });

  const data = markOverlaps(
    await Promise.all(
      budgets.map(evaluateBudget)
    )
  );

  res.json({
    success: true,

    filters: {
      entityCode,
      unassigned,
      ...scope,
    },

    summary: {
      totalBudgets: data.length,

      comparedCount: data.filter(
        (row) =>
          row.comparisonStatus ===
          "Recorded ledger comparison"
      ).length,

      noActivityCount: data.filter(
        (row) =>
          row.comparisonStatus ===
          "No ledger activity"
      ).length,

      unavailableCount: data.filter(
        (row) =>
          row.comparisonStatus === "Unavailable"
      ).length,

      overlappingCount: data.filter(
        (row) => row.overlapWarning
      ).length,
    },

    notice:
      "Actuals are recorded JMD ledger amounts, not proof of complete records or cash available for staffing. Revenue, expenses, and planning-only budgets are not combined into a financial-health score.",

    data,
  });
});

const budgetValues = async (body) => {
  const entityCode = T.text(
    body.entityCode,
    "Business entity"
  ).toUpperCase();

  const values = {
    budgetName: T.text(
      body.budgetName,
      "Budget name"
    ),

    entityCode,
    currency: "JMD",

    budgetYear: Number(body.budgetYear),
    budgetMonth: Number(body.budgetMonth),

    frequency: T.text(
      body.frequency || "Monthly",
      "Frequency"
    ),

    category: T.text(
      body.category,
      "Budget category"
    ),

    budgetType: T.text(
      body.budgetType,
      "Budget type"
    ),

    branch: T.text(
      body.branch || "All Branches",
      "Branch"
    ),

    costCenter: "General",

    plannedAmount: T.amount(
      body.plannedAmount,
      "Planned amount"
    ),

    linkedChartAccountCode: T.text(
      body.linkedChartAccountCode || "",
      "Chart account",
      false
    ),

    linkedChartAccountName: "",

    notes: T.text(
      body.notes || "",
      "Notes",
      false
    ),
  };

  if (
    body.currency &&
    body.currency !== "JMD"
  ) {
    T.fail(
      "This budget comparison supports JMD base currency."
    );
  }

  if (
    body.costCenter &&
    body.costCenter !== "General"
  ) {
    T.fail(
      "New comparisons use General because consistent cost-center attribution is not available in the ledger."
    );
  }

  if (
    ![
      "All Branches",
      "Eltham Park Mainstore",
      "Brown's Town Square",
    ].includes(values.branch)
  ) {
    T.fail("Select a configured branch.");
  }

  const range = getBudgetRange(values);

  await S.resolve(
    entityCode,
    range.periodStart,
    range.periodEnd
  );

  if (
    ["Operating", "Revenue"].includes(
      values.budgetType
    )
  ) {
    if (!values.linkedChartAccountCode) {
      T.fail(
        "Operating and Revenue comparisons require a specific Chart of Accounts mapping."
      );
    }

    const account = await ChartOfAccount.findOne({
      accountCode: values.linkedChartAccountCode,
      status: "Active",
    });

    if (
      !account ||
      (
        values.budgetType === "Revenue"
          ? account.accountCategory !== "Revenue"
          : !["Expense", "Cost of Sales"].includes(
              account.accountCategory
            )
      )
    ) {
      T.fail(
        "Select an Active account matching the budget type."
      );
    }

    values.linkedChartAccountName =
      account.accountName;
  } else {
    values.linkedChartAccountCode = "";
  }

  if (
    values.category === "Revenue" &&
    values.budgetType !== "Revenue"
  ) {
    T.fail(
      "The Revenue category requires the Revenue budget type."
    );
  }

  return values;
};

const createBudget = handle(async (req, res) => {
  const values = await budgetValues(req.body || {});

  const budget = await Budget.create({
    ...values,
    budgetNumber: `BUD-${crypto.randomUUID()}`,
    status: "Active",
  });

  res.status(201).json({
    success: true,
    message:
      "Budget plan saved. No financial transaction was posted.",
    data: await evaluateBudget(budget),
  });
});

const updateBudget = handle(async (req, res) => {
  const budget = await Budget.findOne({
    budgetNumber: T.text(
      req.params.budgetNumber,
      "Budget number"
    ),
  });

  if (!budget) {
    T.fail("Budget not found.", 404);
  }

  if (budget.status !== "Active") {
    T.fail(
      "A Closed budget cannot be edited here.",
      409
    );
  }

  const values = await budgetValues(req.body || {});

  if (
    budget.entityCode &&
    budget.entityCode !== values.entityCode
  ) {
    T.fail(
      "An attributed budget cannot be moved to another business.",
      409
    );
  }

  Object.assign(budget, values);
  await budget.save();

  res.json({
    success: true,
    message:
      "Budget plan updated. Ledger transactions were not changed.",
    data: await evaluateBudget(budget),
  });
});

// A planning document never posts to the accounting engine.
const mongoose = require("mongoose");
const Plan27 = mongoose.models.EKAnnualPlan || mongoose.model("EKAnnualPlan",new mongoose.Schema({
  _id:String,revision:Number,inputs:mongoose.Schema.Types.Mixed,changedBy:String
},{timestamps:true,versionKey:false}));
const planEntity="EK-SP-2026",planKey=planEntity+"-2027";
function cleanPlan(data){
  function parse(obj,fields){
    if(!obj||typeof obj!=="object"||Array.isArray(obj))T.fail("Missing planning values.",400);
    const result={};
    for(const field of fields){
      const v=obj[field];
      if(v===""||v===null){result[field]="";continue;}
      if(!["number","string"].includes(typeof v)||!/^\d{1,10}(\.\d{1,2})?$/.test(String(v))||
        (field==="variable"&&Number(v)>100))T.fail("Check "+field+" in your plan.",400);
      result[field]=String(Number(v));
    }
    return result;
  }
  if(!Array.isArray(data?.months)||data.months.length!==12)T.fail("Provide twelve months.",400);
  return {...parse(data,["cash","floor","card"]),months:data.months.map(x=>parse(x,["sales","fixed","variable","receipts","outflows","charges","finance","payment","ownerPayment"]))};
}
async function planScope(req){
  if(req.params.code!==planEntity)T.fail("Select Eltham Konnect sole trader.",400);
  await S.resolve(planEntity,"2027-01-01","2027-12-31",null,true);
}
const getPlan27=handle(async(req,res)=>{
  await planScope(req);
  const [doc,items,edge]=await Promise.all([
    Plan27.findById(planKey).lean(),
    Budget.find({entityCode:planEntity,budgetYear:2027,frequency:"Monthly",budgetType:{$in:["Operating","Revenue"]}}).lean(),
    require("../models/DebtAccount").findOne({debtNumber:"DEBT-1778817466775"}).select("entityCode currency statementReviews balanceReviews").lean()
  ]);
  let reference=null;
  if(edge&&(!edge.entityCode||edge.entityCode===planEntity)&&(!edge.currency||edge.currency==="JMD")){
    const s=edge.statementReviews?.at(-1),b=edge.balanceReviews?.at(-1);
    reference={statement:s?.amount,date:s?.asOf,current:b?.current,asOf:b?.asOf};
  }
  const checked=[];
  for(let i=0;i<items.length;i+=5)checked.push(...await Promise.all(items.slice(i,i+5).map(evaluateBudget)));
  const months=Array.from({length:12},(_,i)=>{
    const lines=markOverlaps(checked.filter(x=>x.budgetMonth===i+1));
    function group(type){
      const set=lines.filter(x=>x.budgetType===type);
      if(!set.length)return {issue:"No monthly plans"};
      if(set.some(x=>x.overlapWarning))return {issue:"Overlapping plans"};
      if(set.some(x=>x.currency!=="JMD"||!Number.isFinite(x.plannedAmount)))return {issue:"Check plans"};
      const total=k=>set.reduce((n,x)=>n+Math.round(x[k]*100),0)/100;
      const planned=total("plannedAmount");
      if(set.some(x=>x.comparisonStatus!=="Recorded ledger comparison"||!Number.isFinite(x.actualAmount)||!x.ledgerRowCount))
        return {planned,issue:"Incomplete ledger coverage"};
      return {planned,actual:total("actualAmount")};
    }
    return {sales:group("Revenue"),costs:group("Operating")};
  });
  res.json({splitFunding:true,revision:doc?.revision||0,inputs:doc?.inputs||null,canEdit:req.user?.role==="Admin",months,reference});
});
const savePlan27=handle(async(req,res)=>{
  if(req.user?.role!=="Admin")T.fail("Only administrators can save forecasts.",403);
  await planScope(req);
  const revision=req.body?.revision;
  if(!Number.isSafeInteger(revision)||revision<0)T.fail("Refresh your forecast.",400);
  const inputs=cleanPlan(req.body.inputs);
  let doc;
  try{
    doc=await Plan27.findOneAndUpdate({_id:planKey,revision},
      {$set:{inputs,changedBy:String(req.user.userId||req.user._id||req.user.email)},$inc:{revision:1}},
      {new:true,upsert:revision===0,runValidators:true}).lean();
  }catch(err){if(err.code!==11000)throw err;}
  if(!doc)T.fail("A newer forecast exists. Reload before editing.",409);
  res.json({revision:doc.revision,inputs:doc.inputs});
});

module.exports = {
  getPlan27, savePlan27,
  getBudgets,
  createBudget,
  updateBudget,
};