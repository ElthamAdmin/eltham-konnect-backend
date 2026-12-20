const mongoose=require("mongoose");
const crypto=require("crypto");
const router=require("express").Router();
const {protect,requireAdmin}=require("../middleware/authMiddleware");
const Period=require("../models/AccountingPeriod");
const Invoice=require("../models/Invoice");
const History=require("../models/PointsHistory");
const Journal=require("../models/JournalEntry");
const Customer=require("../models/Customer");
const Market=require("../models/MarketplaceInvoice");
const Log=require("../models/POSActionLog");
const {SYSTEM_ACCOUNTS:A}=require("./accountingEngine/accountingConstants");
const schema=new mongoose.Schema({_id:String,revision:Number,done:Boolean,signature:String,exceptions:[mongoose.Schema.Types.Mixed],events:[mongoose.Schema.Types.Mixed]},{versionKey:false});
const State=mongoose.models.EKAccountingChecklist||mongoose.model("EKAccountingChecklist",schema);
const today=()=>new Date(Date.now()-18000000).toISOString().slice(0,10);
const iso=d=>d.toISOString().slice(0,10);
function check(ok,message){if(!ok)throw Object.assign(new Error(message),{status:409});}
const plus=(d,n)=>{const t=new Date(d);t.setUTCDate(t.getUTCDate()+n);return iso(t)};
function schedule(year){
 const out=[],first=year+"-01-01",last=year+"-12-31";
 function add(day,freq,code,label,path,available=day){
  out.push({key:"T/"+day+"/"+code,date:day,available,freq,code,label,path});
 }
 for(let d=first;d<=last;d=plus(d,1)){
  add(d,"Daily","sales","Record all sales and expenses","/finance");
  add(d,"Daily","money","Record cash and bank movements","/finance");
  if(new Date(d).getUTCDay()===0||d===last)add(d,"Weekly","week","Reconcile petty cash, Dropbox, Eltham Park cash and bank accounts","/banking-reconciliation");
  if(plus(d,1).endsWith("-01")){
   for(const [code,label,path] of [
    ["card","Reconcile Business Edge and check business use of personal cards","/banking-reconciliation"],
    ["profit","Generate and save the Profit & Loss statement","/profit-loss"],
    ["draw","Review owner drawings and personal transactions","/general-ledger"],
    ["reserve","Record the amount set aside for estimated tax contributions","/tax-center"],
    ["close","Close the month in Close Period and verify its status","/close-period"]
   ])add(d,"Monthly",code,label,path);
  }
  if(/-(03|06|09|12)-01$/.test(d))add(d,"Quarterly","statutory","Review and pay applicable estimated statutory obligations. Keep payment references.","/tax-center");
 }
 add(year+"-02-01","Annual","forms","Prepare "+(year-1)+" S04 and "+year+" S04A. Check current TAJ dates and retain filing evidence.","/tax-center",first);
 return out.sort((a,b)=>a.date.localeCompare(b.date));
}
const money=n=>Math.round(Number(n||0)*100);
const hash=value=>crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const normalize=s=>String(s||"").trim().toUpperCase();
function reconcile(invoices,history,entries,customers,logs,markets,accounts=new Set()){
 const rows=[],refs=new Map(),live=new Map(),net=new Map();
 for(const c of customers)live.set(c.ekonId,c.pointsBalance);
 for(const h of history){
  net.set(h.customerEkonId,(net.get(h.customerEkonId)||0)+Number(h.points));
  const ref=normalize(h.reference||String(h.action).replace(/^Redeemed on /i,""));
  const alternate=normalize(String(h.action).replace(/^Redeemed on /i,""));
  if(/^Redeemed on /i.test(h.action)&&alternate!==ref){if(!refs.has(alternate))refs.set(alternate,[]);refs.get(alternate).push(h);}
  if(ref){if(!refs.has(ref))refs.set(ref,[]);refs.get(ref).push(h);}
 }
 function row(kind,id,detail,source,extra={}){
  const key="H/"+kind+"/"+id;
  rows.push({key,kind,id,detail,signature:hash([key,detail,source]),...extra});
 }
 const observed=new Map(), index=new Map(), wanted=new Set(invoices.map(i=>normalize(i.invoiceNumber)));
 for(const j of entries){
  const tokens=new Set([normalize(j.reference),...([j.reference,j.memo,...j.lines.map(l=>l.description)].flatMap(s=>normalize(s).split(/[^A-Z0-9-]+/)))]);
  for(const t of tokens)if(wanted.has(t)){if(!index.has(t))index.set(t,[]);index.get(t).push(j);}
 }
 const numbered=new Map(entries.map(j=>[j.entryNumber,j]));
 for(const i of invoices){
  const id=i.invoiceNumber,ref=normalize(id),customer=i.customerEkonId,points=Number(i.pointsRedeemed||0);
  observed.set(id,i);
  const matched=refs.get(ref)||[];
  const red=matched.filter(h=>h.points<0&&/^Redeemed on /i.test(h.action));
  const logged=-red.reduce((s,h)=>s+Number(h.points),0);
  const prefix=[id,customer,i.status,points,i.finalTotal,i.posDiscountAmount,i.createdAt];
  if(points!==logged||red.some(h=>h.customerEkonId!==customer)){
   const eligible=i.status==="Paid"&&points>0&&Number.isSafeInteger(points)&&!matched.length&&live.has(customer)&&/^2026-/.test(i.createdAt);
   row("Points",id,"Invoice "+points+" pts • history "+logged+" pts • "+customer+" • "+i.status,prefix.concat(matched.map(h=>String(h._id)).sort()),{customer,live:live.get(customer),net:net.get(customer)||0,eligible,points:eligible?-points:0,invoiceDate:String(i.createdAt||"").slice(0,10)});
  }
  const candidates=[...new Set([...(index.get(ref)||[]),numbered.get(i.journalEntryNumber)].filter(Boolean))];
  const linked=candidates.filter(j=>j.entryNumber===i.journalEntryNumber||normalize(j.reference)===ref);
  const posted=linked.filter(j=>j.status==="Posted"&&!j.reversedAt&&!j.reversalEntryNumber&&
    (j.entryNumber===i.journalEntryNumber||["Invoice Points","Invoice Charges","POS Discount"].includes(j.sourceModule)));
  const ar=posted.reduce((v,j)=>v+j.lines.reduce((u,l)=>u+(l.accountCode===A.ACCOUNTS_RECEIVABLE?money(l.debit)-money(l.credit):0),0),0);
  const gap=ar-money(i.finalTotal);
  if(!posted.some(j=>j.entryNumber===i.journalEntryNumber)||gap!==0){
   const possible=candidates;
   const ids=possible.map(j=>j.entryNumber+" ("+j.status+", "+j.sourceModule+")").sort();
   const known=posted.some(j=>j.entryNumber===i.journalEntryNumber);
   const why=known?"AR less invoice JMD "+gap/100+(gap>0&&gap===money(i.posDiscountAmount)?" • matches discount":gap>0&&gap===money(points)?" • matches points value":""):"Original journal link missing";
   row("Ledger",id,why+" • invoice JMD "+i.finalTotal,[prefix,ids],{journals:ids.join(" / "),gapJMD:known?gap/100:null});
   const item=rows.at(-1);
   Object.assign(item,assess(i,candidates,accounts,points!==logged||red.some(h=>h.customerEkonId!==customer)));
   item.signature=hash([item.signature,item.assessment,item.verified,i.amountPaid,i.entityCode,candidates.slice().sort((a,b)=>String(a.entryNumber).localeCompare(String(b.entryNumber)))]);
  }
 }
 for(const id of new Set([...net.keys(),...live.keys()])){
  const balance=live.get(id),prior=net.get(id)||0;
  if(balance!==prior)row("Balance",id,"Live "+(balance??"missing")+" • history "+prior+" • difference "+(balance==null?"unknown":balance-prior),[balance,prior],{live:balance,net:prior});
 }
 for(const id of new Set(logs.map(l=>l.invoiceNumber).filter(Boolean))){
  const i=observed.get(id)||markets.find(m=>m.invoiceNumber===id);
  if(!i?.posDiscountAppliedAt||!i.posDiscountAmount)row("Approval",id,"Verify application. Do not sum approvals.",logs.filter(l=>l.invoiceNumber===id).map(l=>l.amount));
 }
 for(const m of markets)if(m.discount>0&&new Date(m.createdAt).getTime()>=Date.parse("2026-01-01T05:00Z")&&new Date(m.createdAt).getTime()<Date.parse("2027-01-01T05:00Z"))
  row("Marketplace",m.invoiceNumber,"Order "+m.orderNumber+" • discount JMD "+m.discount,[m.status,m.discount],{journals:entries.filter(j=>j.reference===m.orderNumber).map(j=>j.entryNumber).join(" / ")});
 return rows;
}
async function scan(session=null){
 const linked=await require("../models/FinancialAccount").find({accountType:{$in:["Cash","Bank"]}},"linkedChartAccountCode").session(session).lean();
 const history=await History.find({},"customerEkonId points reference action").session(session).lean();
 const entries=await Journal.find({},"entryNumber entityId entityCode reference sourceModule memo status reversedAt reversalEntryNumber lines.accountCode lines.description lines.debit lines.credit").session(session).lean();
 const customers=await Customer.find({},"ekonId pointsBalance").session(session).lean();
 const logs=await Log.find({actionType:"Discount Authorization",createdAt:{$gte:new Date("2026-01-01T05:00Z"),$lt:new Date("2027-01-01T05:00Z")}},"invoiceNumber amount").session(session).lean();
 const markets=await Market.find({$or:[{discount:{$gt:0}},{posDiscountAmount:{$gt:0}}]},"invoiceNumber orderNumber discount createdAt status posDiscountAmount posDiscountAppliedAt").session(session).lean();
 const invoices=await Invoice.find({$or:[{createdAt:/^2026-/,pointsRedeemed:{$gt:0}},{invoiceNumber:{$in:logs.map(l=>l.invoiceNumber)}},{posDiscountAppliedAt:{$gte:new Date("2026-01-01T05:00Z"),$lt:new Date("2027-01-01T05:00Z")}}]},"invoiceNumber customerEkonId status pointsRedeemed posDiscountAmount finalTotal createdAt journalEntryNumber amountPaid entityCode entityId posDiscountAppliedAt").session(session).lean();
 return reconcile(invoices,history,entries,customers,logs,markets,new Set(linked.map(x=>x.linkedChartAccountCode)));
}
router.use(protect,requireAdmin,(req,res,next)=>{res.set("Cache-Control","private, no-store");next()});
const handle=fn=>async(req,res)=>{try{await fn(req,res)}catch(e){if(!e.status)console.error("EK routine",e.message);res.status(e.status||500).json({message:e.status?e.message:"Unable to load or save. Refresh to check the result."})}};
function yearOf(raw){const year=Number(raw);check(Number.isInteger(year)&&year>=2027&&year<=2099,"Invalid year.");return year}
router.get("/",handle(async(req,res)=>{
 const history=req.query.mode==="history",year=yearOf(req.query.year);
 const items=history?await scan():schedule(year);
 const states=await State.find({_id:history?/^H\//:new RegExp("^T/"+year+"-")}).lean();
 const by=new Map(states.map(s=>[s._id,s]));
 for(const item of items){
  const s=by.get(item.key);by.delete(item.key);
  item.exceptions=s?.exceptions||[];item.exception=current(s);item.revision=s?.revision||0;item.events=s?.events||[];
  item.stale=!!s?.done&&history&&s.signature!==item.signature;
  item.done=!!s?.done&&!item.stale;
 }
 if(history)for(const i of items)if(!i.done&&!i.stale&&!i.exception)i.suggestion=propose(i);
 res.json({items,yearEnd:history?await yearView():undefined,archive:[...by.values()],today:today()});
}));
router.post("/",handle(async(req,res)=>{
 const b=req.body||{},key=String(b.key||""),history=key.startsWith("H/"),date=today(),note=String(b.note||"").trim();
 check(typeof b.done==="boolean"&&Number.isInteger(b.revision)&&b.revision>=0&&note.length>=5&&note.length<=500,"Give a reason or evidence reference of 5 to 500 characters.");
 const list=history?await scan():key.startsWith("Y/")?checks:schedule(yearOf(b.year)),item=list.find(i=>i.key===key);
 check(item,"This item has changed. Refresh first.");
 if(history&&b.done)check(!current(await State.findOne({_id:key}).lean()),"Clear the exception with a reason before approving.");
 if(history)check(item.signature===b.signature,"Source records changed. Refresh first.");
 if(!history&&b.done)check(item.available<=date,"This task is still in preview.");
 if(item.code==="close"&&b.done){
  const p=await Period.findOne({fiscalYear:Number(item.date.slice(0,4)),periodMonth:Number(item.date.slice(5,7))}).lean();
  check(["Closed","Locked"].includes(p?.status),"Close the accounting period in EKOS first.");
 }
 const event={at:new Date(),actor:req.user.userId||req.user._id,name:req.user.fullName||req.user.email,done:b.done,note,source:item.detail||item.label};
 if(history&&item.eligible&&b.done){
  const d=String(b.activityDate||"");
  check(/^2026-\d\d-\d\d$/.test(d)&&Number.isFinite(Date.parse(d))&&iso(new Date(d))===d&&d>=item.invoiceDate&&d<=date,"Enter the verified 2026 redemption date on or after the invoice date.");
  Object.assign(event,{activityDate:d,customer:item.customer,points:item.points,invoice:item.id});
 }
 const update={$inc:{revision:1},$set:{done:b.done,signature:item.signature||""},$push:{events:event}};
 try{
 const result=await State.findOneAndUpdate({_id:key,revision:b.revision},update,{new:true,upsert:b.revision===0}).lean();
 check(result,"Changed by another session. Refresh first.");res.json({ok:true});
 }catch(e){if(e.code===11000)check(false,"Already saved. Refresh first.");throw e}
}));
function assess(i,js,accounts,missing){
 const original=js.filter(j=>j.sourceModule==="Invoices"&&normalize(j.reference)===normalize(i.invoiceNumber));
 const payments=js.filter(j=>j.sourceModule==="POS"&&normalize(j.reference)===normalize("Shipping invoice "+i.invoiceNumber));
 const netAR=j=>j.lines.reduce((s,l)=>s+(l.accountCode===A.ACCOUNTS_RECEIVABLE?money(l.debit)-money(l.credit):0),0);
 const amounts="Invoice JMD "+i.finalTotal+" · issue AR "+(original.length===1?netAR(original[0])/100:"unknown")+" · payment AR "+(payments.length===1?-netAR(payments[0])/100:"unknown");
 const block=why=>({verified:false,assessment:amounts+" · "+why});
 if(original.length!==1||payments.length!==1||js.length!==2)return block("Requires one unique issue and payment pair");
 const [a,b]=[original[0],payments[0]],n=money(i.finalTotal);
 if(!a.entryNumber||!b.entryNumber||a.entryNumber===b.entryNumber||i.journalEntryNumber||js.some(j=>j.status!=="Posted"||j.reversedAt||j.reversalEntryNumber))return block("Check links or journal status");
 if(!i.entityCode||js.some(j=>j.entityCode!==i.entityCode||String(j.entityId||"")!==String(i.entityId||"")))return block("Business identity unconfirmed");
 if(missing||i.status!=="Paid"||!/^2026-/.test(i.createdAt)||n<=0||money(i.amountPaid)!==n||i.posDiscountAmount)return block("Check payment, date, points or discount");
 const exact=x=>Number.isFinite(x)&&Number.isSafeInteger(n)&&Math.abs(x*100-n)<0.000001;
 const pair=(j,d,c)=>j.lines.length===2&&j.lines.some(l=>d(l.accountCode)&&exact(l.debit)&&l.credit===0)&&j.lines.some(l=>l.accountCode===c&&exact(l.credit)&&l.debit===0);
 if(!exact(i.finalTotal)||!exact(i.amountPaid)||!pair(a,x=>x===A.ACCOUNTS_RECEIVABLE,A.SHIPPING_REVENUE)||!pair(b,x=>x&&accounts.has(x)&&![A.ACCOUNTS_RECEIVABLE,A.SHIPPING_REVENUE].includes(x),A.ACCOUNTS_RECEIVABLE))return block("Check accounts and amounts");
 return {verified:true,assessment:amounts+" · matched "+a.entryNumber+" / "+b.entryNumber+" · "+i.entityCode};
}
const secret=crypto.randomBytes(32);
async function prepare(rows,actor,session=null){
 check(Array.isArray(rows)&&rows.length&&rows.length<=100&&new Set(rows.map(x=>x?.key)).size===rows.length,"Select 1–100 distinct items.");
 const items=await scan(session);
 const by=new Map(items.map(i=>[i.key,i]));
 const states=await State.find({_id:/^H\//}).session(session).lean();
 const prior=new Map(states.map(s=>[s._id,s]));
 const changes=rows.map(x=>{
  const i=by.get(x?.key),s=prior.get(x?.key);
  check(i&&!current(s)&&(i.verified||i.eligible)&&x.signature===i.signature&&x.revision===(s?.revision||0)&&!(s?.done&&s.signature===i.signature),"Selection changed or already approved. Refresh.");
  const note=typeof x.note==="string"?x.note.trim():"";
  check(note.length>=5&&note.length<=500,"Enter evidence of 5 to 500 characters for "+i.id);
  const change={key:i.key,invoice:i.id,revision:x.revision,signature:i.signature,note,source:[i.detail,i.assessment,i.journals].filter(Boolean).join(" · ")};
  if(i.eligible){
   const d=x.activityDate;
   check(typeof d==="string"&&/^2026-\d\d-\d\d$/.test(d)&&Number.isFinite(Date.parse(d))&&iso(new Date(d))===d&&d>=i.invoiceDate&&d<=today(),"Verify the 2026 redemption date for "+i.id);
   Object.assign(change,{customer:i.customer,activityDate:d,points:i.points});
  }
  return change;
 });
 const impact=[...new Set(changes.map(c=>c.customer).filter(Boolean))].map(customer=>{
  const i=items.find(x=>x.eligible&&x.customer===customer);
  const same=items.filter(x=>x.eligible&&x.customer===customer);
  const previous=same.filter(x=>{const s=prior.get(x.key);return s?.done&&s.signature===x.signature}).reduce((s,x)=>s+x.points,0);
  const delta=changes.filter(x=>x.customer===customer).reduce((s,x)=>s+x.points,0);
  const after=i.net+previous+delta;
  check([i.live,i.net,delta,after].every(Number.isSafeInteger),"Missing customer figures for "+customer);
  return {customer,live:i.live,recorded:i.net,previous,delta,after,gap:i.live-after};
 });
 return {actor,changes,impact};
}
function token(plan,time){return crypto.createHmac("sha256",secret).update(JSON.stringify([plan,time])).digest("hex")}
router.post("/bulk",handle(async(req,res)=>{
 const {rows,action,time,proof}=req.body||{},actor=String(req.user.userId||req.user._id||"");
 check(actor,"Missing admin identity.");
 if(action==="preview"){
  const plan=await prepare(rows,actor),stamp=Date.now();
  return res.json({...plan,time:stamp,proof:token(plan,stamp)});
 }
 check(action==="confirm"&&Number.isSafeInteger(time)&&time<=Date.now()&&Date.now()-time<600000,"Preview again within ten minutes.");
 const batchId=crypto.randomUUID();
 try{
 await mongoose.connection.transaction(async session=>{
  const plan=await prepare(rows,actor,session);
  check(proof===token(plan,time),"Data or session changed. Preview again.");
  for(const c of plan.changes){
   const event={...c,actor,batchId,name:req.user.fullName||req.user.email||actor,at:new Date(),done:true,impact:plan.impact.find(v=>v.customer===c.customer)};
   const saved=await State.findOneAndUpdate({_id:c.key,revision:c.revision},{$inc:{revision:1},$set:{done:true,signature:c.signature},$push:{events:event}},{session,new:true,upsert:c.revision===0}).lean();
   check(saved,"Concurrent change. Refresh before retrying.");
  }
 },{readConcern:{level:"snapshot"},writeConcern:{w:"majority"}});
 }catch(e){if(e.code===11000)check(false,"Already saved. Refresh.");throw e}
 res.json({batchId,count:rows.length});
}));

const categories=["Possible manual points deduction after checkout","Explained by EK Points","Explained by customer discount","Historical records incomplete","Possible opening balance difference","Supporting evidence unavailable","Further investigation required","Clear classification"];
const benefits=["Unknown","Discount on invoice","Refund or credit provided","No benefit provided"];
function current(s){const e=s?.exceptions?.at(-1);return e&&e.category!==categories[7]?e:null}
router.post("/exceptions",handle(async(req,res)=>{
 const {rows,category,benefit,note}=req.body||{};
 const actor=String(req.user.userId||req.user._id||"");
 check(actor&&categories.includes(category)&&typeof note==="string"&&note.trim().length>=5&&note.length<=500,"Choose a category and enter a note of 5 to 500 characters.");
 check(Array.isArray(rows)&&rows.length>=1&&rows.length<=100&&new Set(rows.map(v=>v?.key)).size===rows.length,"Select 1–100 distinct open records.");
 const manual=category===categories[0];
 if(manual)check(benefits.includes(benefit)&&(benefit==="Unknown"||rows.length===1),"Record a known customer outcome individually.");
 const batchId=crypto.randomUUID();
 try{
 await mongoose.connection.transaction(async session=>{
  const items=new Map((await scan(session)).map(x=>[x.key,x]));
  const states=new Map((await State.find({_id:/^H\//}).session(session).lean()).map(s=>[s._id,s]));
  for(const row of rows){
   const i=items.get(row?.key),s=states.get(row?.key);
   check(i&&i.signature===row.signature&&row.revision===(s?.revision||0)&&!(s?.done&&s.signature===i.signature),"Record changed or completed. Refresh and review again.");
   check(!manual||i.kind==="Points"||i.kind==="Balance","Manual deductions apply only to points or balance checks.");
   check(category!==categories[4]||i.kind==="Balance","Select a balance check.");
   check(category!==categories[7]||current(s),"No classification to clear.");
   check(rows.length===1||(!current(s)&&manual&&i.kind==="Balance"&&i.live<i.net),"Group notes are limited to unclassified lower balances.");
   const event={batchId,at:new Date(),actor,name:req.user.fullName||req.user.email||actor,source:i.detail,signature:i.signature,category,note:note.trim(),benefit:manual?benefit:""};
   check(!current(s)||["category","benefit","note","signature"].some(k=>event[k]!==current(s)[k]),"This note is already recorded.");
   const saved=await State.findOneAndUpdate({_id:i.key,revision:row.revision},{$inc:{revision:1},$set:{done:false},$push:{exceptions:event}},{new:true,session,upsert:row.revision===0}).lean();
   check(saved,"Concurrent change. Refresh.");
  }
 },{readConcern:{level:"snapshot"},writeConcern:{w:"majority"}});
 }catch(e){if(e.code===11000)check(false,"Already updated. Refresh.");throw e}
 res.json({batchId,count:rows.length});
}));

const Year=require("../models/FiscalYear");
const checks=[
 "Confirm all 2026 sales, expenses, payroll, payments and refunds through 31 December.",
 "Reconcile cash, Dropbox, bank and business card balances to counts and statements.",
 "Verify receivables, payables and owner drawings. Review financial effects of unresolved exceptions and document decisions.",
 "Verify trial balance and retain final profit and loss, balance sheet and exceptions report.",
 "Compare January opening assets and liabilities with December closing balances, including JMD, USD and cards. Check for duplicate entries.",
 "Verify opening equity and outstanding invoices. Retain the opening balance comparison.",
 "Verify customer points carried forward without reapplying historical deductions."
].map((label,n)=>({key:"Y/2026/"+n,label,opening:n>=4,available:"2027-01-01"}));
function propose(i){
 if(i.kind==="Ledger"){
  if(i.detail.includes("matches points value"))return "Amount matches EK Points";
  if(i.detail.includes("matches discount"))return "Amount matches POS discount";
  if(i.detail.startsWith("Original journal link missing"))return "Historical records incomplete";
 }
 if(i.kind==="Points"&&i.eligible)return "Historical records incomplete";
 return "Further investigation required";
}
async function yearView(){
 const years=await Year.find({fiscalYear:{$in:[2026,2027]}},"fiscalYear status allowPosting startDate endDate").lean();
 const periods=await Period.find({fiscalYear:{$in:[2026,2027]}},"fiscalYear periodMonth startDate endDate status allowPosting validationStatus validationWarnings validationErrors").lean();
 const states=await State.find({_id:/^Y\/2026\//}).lean();
 return {years,periods,checks:checks.map(c=>{const s=states.find(x=>x._id===c.key);return {...c,done:!!s?.done,revision:s?.revision||0,events:s?.events||[]}})};
}
router.post("/year-notes",handle(async(req,res)=>{
 const {rows}=req.body||{},actor=String(req.user.userId||req.user._id||"");
 check(actor&&Array.isArray(rows)&&rows.length>0&&rows.length<=200&&new Set(rows.map(r=>r?.key)).size===rows.length,"Select 1–200 distinct checks.");
 const batchId=crypto.randomUUID();
 try{
 await mongoose.connection.transaction(async session=>{
  const items=new Map((await scan(session)).map(i=>[i.key,i]));
  const prior=new Map((await State.find({_id:/^H\//}).session(session).lean()).map(s=>[s._id,s]));
  const pending=rows.map(r=>{
   const i=items.get(r?.key),s=prior.get(r?.key);
   check(i&&!s?.done&&!current(s)&&i.signature===r.signature&&r.revision===(s?.revision||0)&&r.category===propose(i),"Review changed. Refresh before selecting again.");
   return {i,r};
  });
  for(const {i,r} of pending){
   const event={actor,batchId,name:req.user.fullName||req.user.email||actor,at:new Date(),category:r.category,source:i.detail,signature:i.signature,note:"Year-end triage only. "+(i.assessment||i.detail)+" · Unresolved. No posting or redemption authorized."};
   const result=await State.findOneAndUpdate({_id:i.key,revision:r.revision},{$inc:{revision:1},$set:{done:false},$push:{exceptions:event}},{session,new:true,upsert:r.revision===0}).lean();
   check(result,"Record changed. Refresh.");
  }
 },{readConcern:{level:"snapshot"},writeConcern:{w:"majority"}});
 }catch(e){if(e.code===11000)check(false,"Already documented. Refresh.");throw e}
 res.json({batchId,count:rows.length});
}));

module.exports=router;
module.exports.testHelpers={schedule,reconcile};
