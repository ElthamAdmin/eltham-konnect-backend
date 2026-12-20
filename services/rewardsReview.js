const History = require("../models/PointsHistory");
const Customer = require("../models/Customer");
const Invoice = require("../models/Invoice");
const Market = require("../models/MarketplaceInvoice");
const Log = require("../models/POSActionLog");
const Journal = require("../models/JournalEntry");
const { SYSTEM_ACCOUNTS } = require("./accountingEngine/accountingConstants");
const cents = n => Math.round(Number(n || 0)*100);
const day = t => t && Number.isFinite(Date.parse(t)) ? new Date(new Date(t).getTime()-18000000).toISOString().slice(0,10) : "";
const valid = d => /^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d);
function group(a,n){
  if (/^Imported opening/i.test(a)) return "Imported opening";
  if (/^(Customer record|Import) adjustment/i.test(a)) return "Adjustment";
  if (/^Redeemed on /i.test(a) && n<0) return "Redeemed";
  if (/expir/i.test(a) && n<0) return "Expired";
  if (/revers|restor|refund/i.test(a)) return "Reversal or refund";
  if (n>0) {
    if (/referral/i.test(a)) return "Referral";
    if (/resolved from unmatched queue/i.test(a)) return "Unmatched package resolved";
    if (/warehouse/i.test(a)) return "Package";
    if (/game|rewards hub/i.test(a)) return "Game or prize";
  }
  return n>0?"Other credit":n<0?"Other debit":"Zero";
}
function report(year,history,customers,invoices,logs,journals){
  const inYear=d=>d.slice(0,4)===year;
  const points=[], balances=[], discounts=[], approvals=[], review=[], summary=[];
  const accounts=new Map(), used=new Map(), invoicesSeen=new Set(), activity=new Set();
  const warn=(id,issue)=>review.push({id,issue});
  function account(id){
    if(!accounts.has(id)) accounts.set(id,{id,priorRecordedNet:0,credits:0,debits:0,throughYearNet:0,allHistoryNet:0,currentBalance:null});
    return accounts.get(id);
  }
  for(const c of customers) {
    const row=account(c.ekonId);
    if(row.currentBalance!==null) warn(c.ekonId,"Duplicate customer ID");
    row.currentBalance=Number(c.pointsBalance??0);
  }
  const totals=new Map();
  for(const h of history){
    const id=h.customerEkonId, n=Number(h.points), d=valid(h.date)?h.date:day(h.createdAt);
    if(!Number.isFinite(n)||!d){warn(String(h._id),"Invalid points or date. Excluded from totals.");continue;}
    const row=account(id), kind=group(h.action,n);
    row.allHistoryNet+=n;
    if(d.slice(0,4)<year) row.priorRecordedNet+=n;
    const ref=h.reference||(/^Redeemed on /i.test(h.action)?h.action.slice(12).trim():"");
    if(kind==="Redeemed"&&ref) used.set(ref,(used.get(ref)||0)-n);
    if(!inYear(d)) continue;
    if(kind==="Redeemed"){
      if(ref) activity.add(ref); else warn(id,"Missing redemption reference");
    }
    if(!valid(h.date)) warn(id,"Used Jamaica creation day in place of missing or invalid activity date");
    if(kind.startsWith("Other")||kind==="Zero") warn(String(h._id),"Check points category");
    if(n>0) row.credits+=n; else row.debits-=n;
    totals.set(kind,(totals.get(kind)||0)+n);
    points.push({date:d,id,kind,points:n,reference:ref,action:h.action,note:h.note,record:String(h._id),createdJamaica:day(h.createdAt)});
  }
  for(const r of accounts.values()){
    r.throughYearNet=r.priorRecordedNet+r.credits-r.debits;
    if(r.currentBalance===null||r.currentBalance!==r.allHistoryNet) warn(r.id,"Live balance differs from all recorded movements or customer missing. Check opening points.");
    if(r.credits||r.debits||r.priorRecordedNet||r.currentBalance||r.allHistoryNet||r.currentBalance===null) balances.push(r);
  }
  const entries=new Map();
  for(const j of journals){
    if(!entries.has(j.reference)) entries.set(j.reference,[]);
    entries.get(j.reference).push(j);
  }
  const auth=new Set(), found=new Set();
  for(const l of logs){
    const date=day(l.createdAt);
    if(!inYear(date)) continue;
    const key=l.invoiceType+"|"+l.invoiceNumber;
    auth.add(key);
    approvals.push({date,type:l.invoiceType,invoice:l.invoiceNumber,amountJMD:l.amount,reason:l.reason,branch:l.branch,approvedBy:l.approvedByName,createdUTC:l.createdAt,record:String(l._id)});
  }
  let base=0,off=0,net=0;
  const checks=[], marketplace=[], postings=[];
  let posted=0;
  for(const j of journals){
    if(j.sourceModule!=="Invoice Charges"||!String(j.memo).startsWith("POS discount | ")||!inYear(String(j.entryDate)))continue;
    const change=j.lines.reduce((sum,l)=>l.accountCode===SYSTEM_ACCOUNTS.ACCOUNTS_RECEIVABLE?sum+cents(l.credit)-cents(l.debit):sum,0);
    const active=j.status==="Posted"&&!j.reversalEntryNumber&&!j.reversedAt;
    postings.push({date:j.entryDate,invoice:j.reference,journal:j.entryNumber,status:j.status,discountChangeJMD:change/100,entity:j.entityCode,active});
    if(active) posted+=change; else warn(j.reference,"Review reversed or unposted discount journal");
  }
  for(const i of invoices){
    const ref=i.invoiceNumber, date=day(i.posDiscountAppliedAt), type=i.type, key=type+"|"+ref;
    found.add(key);
    if(type==="Marketplace"&&i.discount>0&&inYear(day(i.createdAt))){
      marketplace.push({date:day(i.createdAt),invoice:ref,order:i.orderNumber,status:i.status,originalDiscountJMD:i.discount,customer:i.customerKey});
      warn(ref,"Check original Marketplace discount against order revenue. Separate from POS discounts.");
    }
    const relevant=type==="Shipping"&&(activity.has(ref)||Number(i.pointsRedeemed)>0&&inYear(String(i.createdAt||"").slice(0,10)));
    if(type==="Shipping") invoicesSeen.add(ref);
    if(!relevant&&!inYear(date)&&!auth.has(key)&&!(i.posDiscountAmount&&!date)) continue;
    const redeemed=used.get(ref)||0;
    const eligible=["Paid","Unpaid","Partially Paid"].includes(i.status);
    if(type==="Shipping"){
      const list=(entries.get(ref)||[]).filter(j=>j.status==="Posted"&&!j.reversedAt&&!j.reversalEntryNumber&&(j.entryNumber===i.journalEntryNumber||["Invoice Points","Invoice Charges","POS Discount"].includes(j.sourceModule)));
      const ar=list.reduce((sum,j)=>sum+j.lines.reduce((v,line)=>line.accountCode===SYSTEM_ACCOUNTS.ACCOUNTS_RECEIVABLE?v+cents(line.debit)-cents(line.credit):v,0),0);
      checks.push({invoice:ref,entity:i.entityCode,status:i.status,invoiceJMD:i.finalTotal,issuanceAndAdjustmentsARJMD:list.length?ar/100:null,invoicePoints:i.pointsRedeemed||0,allTimeRedeemed:redeemed,journals:list.map(j=>j.entryNumber).join(" / ")});
      if(!list.some(j=>j.entryNumber===i.journalEntryNumber)||ar!==cents(i.finalTotal)) warn(ref,"Review original journal and adjustments against invoice total");
      if(redeemed!==Number(i.pointsRedeemed||0)||!eligible) warn(ref,"Review points history and invoice status");
    } else warn(ref,"Verify Marketplace sales posting separately");
    if(!inYear(date)){
      if(auth.has(key)||i.posDiscountAmount) warn(ref,"Discount missing a date or replaced outside selected year");
      continue;
    }
    const amount=cents(i.posDiscountAmount), before=cents(i.prePosDiscountTotal), after=cents(i.finalTotal);
    const included=eligible&&amount>0&&before-amount===after&&after>=0;
    if(!included) warn(ref,"Excluded discount. Review invoice status and amounts");
    if(!auth.has(key)||!i.posDiscountReason) warn(ref,"Missing authorization or reason");
    if(included){base+=before;off+=amount;net+=after;}
    discounts.push({date,type,invoice:ref,customer:i.customerEkonId||i.customerKey,entity:i.entityCode||"Unassigned",status:i.status,beforePOSJMD:before/100,discountJMD:amount/100,afterPOSJMD:after/100,reason:i.posDiscountReason,approvedBy:i.posDiscountApprovedBy,included});
  }
  for(const key of auth) if(!found.has(key)) warn(key,"Approval without invoice");
  for(const ref of activity) if(!invoicesSeen.has(ref)) warn(ref,"Redemption without matching shipping invoice");
  for(const [kind,value] of totals) summary.push({measure:kind,value,unit:"signed points"});
  for(const [measure,value] of [["Before POS discount",base],["POS discount",off],["After POS discount",net]]) summary.push({measure,value:value/100,unit:"JMD on included invoices only"});
  summary.unshift({measure:"Net posted package discount changes (v2 only)",value:posted/100,unit:"JMD, separate reconciliation measure"});
  return {year,marketplace,postings,generatedUTC:new Date().toISOString(),summary,points,balances,discounts,approvals,checks,review};
}
module.exports=async (req,res)=>{
  const y=String(req.query.year||"");
  if(!/^20\d\d$/.test(y)) return res.status(400).json({message:"Choose a year from 2000 to 2099."});
  res.set("Cache-Control","private, no-store");
  try{
    const fields="orderNumber discount invoiceNumber customerEkonId customerKey entityCode status createdAt prePosDiscountTotal posDiscountAmount posDiscountAppliedAt posDiscountReason posDiscountApprovedBy finalTotal pointsRedeemed journalEntryNumber";
    const [history,customers,logs]=await Promise.all([
      History.find({},"customerEkonId points date action reference note createdAt").sort({date:1,createdAt:1,_id:1}).lean(),
      Customer.find({},"ekonId pointsBalance").lean(),
      Log.find({actionType:"Discount Authorization",createdAt:{$gte:new Date(y+"-01-01T05:00:00Z"),$lt:new Date((Number(y)+1)+"-01-01T05:00:00Z")}}).sort({createdAt:1}).lean()
    ]);
    const refs=logs.map(l=>l.invoiceNumber);
    for(const h of history) if(/^Redeemed on /i.test(h.action)) refs.push(h.reference||h.action.slice(12).trim());
    const filter={$or:[{posDiscountAmount:{$gt:0}},{invoiceNumber:{$in:refs}}]};
    const shipping=await Invoice.find({$or:[...filter.$or,{pointsRedeemed:{$gt:0}}]},fields).lean();
    const market=await Market.find({$or:[...filter.$or,{discount:{$gt:0}}]},fields).lean();
    const journals=await Journal.find({$or:[{reference:{$in:shipping.map(i=>i.invoiceNumber)}},{sourceModule:"Invoice Charges",memo:/^POS discount \| /,entryDate:{$gte:y+"-01-01",$lte:y+"-12-31"}}]},"entryDate memo entityCode reference entryNumber sourceModule status reversedAt reversalEntryNumber lines.accountCode lines.debit lines.credit").lean();
    res.json(report(y,history,customers,[...shipping.map(i=>({...i,type:"Shipping"})),...market.map(i=>({...i,type:"Marketplace"}))],logs,journals));
  }catch(error){console.error("Rewards review",error.message);res.status(500).json({message:"Could not build the annual review."});}
};
module.exports.report=report;
