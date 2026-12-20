const FinancialAccount = require("../models/FinancialAccount");
const AccountTransaction = require("../models/AccountTransaction");
const ChartOfAccount = require("../models/ChartOfAccount");
const mongoose = require("mongoose");
const { createHash } = require("crypto");
const Ledger = require("../models/GeneralLedgerTransaction");
const { reverseBankingTransaction } = require("../services/bankingReversalService");
const { postOwnerDeposit, postOwnerDrawing, transferFunds } = require("../services/accountingService");

const getTransactions = async (req, res) => {
  try {
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 10);
    const skip = (page - 1) * limit;

    const total = await AccountTransaction.countDocuments();

    const transactions = await AccountTransaction.find()
      .sort({ transactionDate: -1, _id: -1 })
      .skip(skip)
      .limit(limit);

    res.json({
      success: true,
      message: "Account transactions retrieved successfully",
      totalTransactions: total,
      data: transactions,
      pagination: {
        total,
        page,
        pages: Math.ceil(total / limit),
        limit,
      },
    });
  } catch (error) {
    console.error("Error getting account transactions:", error);
    res.status(500).json({
      success: false,
      message: "Failed to retrieve account transactions",
      error: error.message,
    });
  }
};

function check(condition, message, statusCode = 400) {
  if (!condition) throw Object.assign(new Error(message), { statusCode });
}

function failure(res, error) {
  const status = [400, 403, 404, 409, 422].includes(error.statusCode)
    ? error.statusCode : error.code === 11000 ? 409 : 500;
  if (status === 500) console.error("Banking request failed", error);
  const message = status === 500 ? "Could not confirm posting. Check history before retrying with the same request ID."
    : error.code === 11000 ? "Duplicate record. Check banking history." : error.message;
  return res.status(status).json({ success: false, message });
}

function parse(req, transfer) {
  const b = req.body || {};
  const actor = String(req.user?.userId || req.user?._id || req.user?.id || "");
  check(actor, "Sign in again.", 403);
  const id = b.paymentRequestId;
  check(typeof id === "string" && /^[a-zA-Z0-9_-]{16,100}$/.test(id),
    "Missing or invalid banking request ID. Refresh the finance page.");
  const type = transfer ? "Transfer" : b.transactionType;
  check(transfer || ["Deposit","Owner Deposit","Withdrawal","Owner Drawing"].includes(type),
    "Select an owner deposit or drawing.");
  const from = transfer ? b.fromAccountNumber : b.accountNumber;
  const to = transfer ? b.toAccountNumber : "";
  check(typeof from === "string" && from.trim() && typeof to === "string" &&
    (!transfer || (to.trim() && from !== to)), "Select valid, distinct accounts.");
  const amount = Number(b.amount);
  check(["number","string"].includes(typeof b.amount) && /^\d+(\.\d{1,2})?$/.test(String(b.amount)) &&
    amount > 0 && Number.isSafeInteger(Math.round(amount * 100)), "Enter a positive amount with up to two decimals.");
  const date = b.transactionDate ?? "";
  const postingDate = date === "" ? new Date().toLocaleDateString("sv-SE", { timeZone: "America/Jamaica" }) : date;
  check(typeof postingDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(postingDate) &&
    Number.isFinite(Date.parse(postingDate)) && new Date(postingDate).toISOString().slice(0,10) === postingDate,
    "Enter a valid transaction date.");
  const reference = b.reference ?? "";
  const notes = b.notes ?? "";
  check(typeof reference === "string" && typeof notes === "string", "Invalid reference or notes.");
  // Hash the selected date so a retry across Jamaica midnight can recover the original result.
  const hash = createHash("sha256").update(JSON.stringify([actor,type,from,to,amount,date,reference,notes])).digest("hex");
  return { actor, key: "banking-" + id, hash, from, to, amount, type, postingDate, reference, notes };
}

async function accountFor(number, session) {
  const a = await FinancialAccount.findOne({ accountNumber: number, status: "Active" }).session(session);
  check(a, "Active account not found.", 404);
  const code = a.linkedChartAccountCode;
  check(code && !["1000","1020"].includes(code), "Review the linked chart account.", 409);
  const count = await FinancialAccount.countDocuments({ linkedChartAccountCode: code }).session(session);
  const chart = await ChartOfAccount.findOne({ accountCode: code, status: "Active" }).session(session);
  check(count === 1 && chart && Number.isFinite(a.currentBalance) && chart.currentBalance === a.currentBalance,
    "Review the account link and balance before posting.", 409);
  return a;
}

async function replay(p, session) {
  const row = await AccountTransaction.findOne({ paymentRequestId: p.key }).session(session);
  if (!row) return null;
  check(row.paymentRequestChannel === "Banking" && row.paymentRequestActorId === p.actor &&
    row.paymentRequestHash === p.hash, "Request ID already used for different details.", 409);
  let data = row;
  if (p.to) {
    const transferIn = await AccountTransaction.findOne({
      journalEntryNumber: row.journalEntryNumber, transactionType: "Transfer In", accountNumber: p.to
    }).session(session);
    check(transferIn, "Incomplete transfer. Review required.", 409);
    data = { transferOut: row, transferIn };
  }
  return { success: true, replayed: true, message: "Already recorded. No new posting was made.", data };
}

async function post(p, user, session) {
  const prior = await replay(p, session);
  if (prior) return prior;
  const a = await accountFor(p.from, session);
  const b = p.to ? await accountFor(p.to, session) : null;
  check(!b || a.currency === b.currency, "Cross-currency transfers require a conversion workflow.");
  const out = !!b || ["Withdrawal","Owner Drawing"].includes(p.type);
  check(!out || a.accountType === "Credit Card" || a.currentBalance >= p.amount, "Insufficient balance.");
  const reference = p.reference || (b ? "Transfer " + a.accountName + " → " + b.accountName : "");
  const workflow = b ? transferFunds : out ? postOwnerDrawing : postOwnerDeposit;
  const j = await workflow({
    financialAccount: a, fromAccount: a, toAccount: b, amount: p.amount,
    reference: reference || p.type, notes: p.notes, transactionDate: p.postingDate, user, session
  });
  check(j.entityCode && j.entryDate === p.postingDate, "Check journal business and posting date.", 409);
  const branch = a.branchName || "";
  const actor = user.fullName || user.name || user.email || p.actor;
  j.branch = b && branch !== (b.branchName || "") ? "" : branch;
  j.postedBy = actor;
  j.postedAt = new Date();
  await j.save({ session });
  for (const line of j.lines) {
    const lineBranch = b && line.accountCode === b.linkedChartAccountCode ? b.branchName || "" : branch;
    const result = await Ledger.updateOne({ entryNumber: j.entryNumber, accountCode: line.accountCode },
      { $set: { branch: lineBranch, postedBy: actor, postedAt: j.postedAt } }, { session });
    check(result.matchedCount === 1, "Could not verify ledger line.", 409);
  }
  const row = (account, type, direction) => ({
    accountNumber: account.accountNumber, accountName: account.accountName,
    linkedChartAccountCode: account.linkedChartAccountCode, branch: account.branchName || "",
    entityId: j.entityId, entityCode: j.entityCode, cashierUserId: p.actor, cashierName: actor,
    journalEntryNumber: j.entryNumber, ledgerReference: j.entryNumber,
    transactionType: type, transactionDirection: direction, amount: p.amount,
    transactionCurrency: account.currency, exchangeRate: account.exchangeRate || 1,
    reference, notes: p.notes, transactionDate: new Date(p.postingDate)
  });
  // One unique request key covers both transfer legs. The transaction number is also unique.
  const number = "TRN-" + p.key;
  const [first] = await AccountTransaction.create([{
    ...row(a, b ? "Transfer Out" : p.type, out ? "Withdrawal" : "Deposit"),
    transactionNumber: number, paymentRequestId: p.key, paymentRequestHash: p.hash,
    paymentRequestActorId: p.actor, paymentRequestChannel: "Banking"
  }], { session });
  const updatedAccount = await FinancialAccount.findById(a._id).session(session);
  if (!b) return { success: true, message: "Account transaction posted successfully", data: first, updatedAccount };
  const [transferIn] = await AccountTransaction.create([{
    ...row(b, "Transfer In", "Deposit"), transactionNumber: number + ".IN"
  }], { session });
  const dest = await FinancialAccount.findById(b._id).session(session);
  return { success: true, message: "Transfer posted successfully", data: { transferOut: first, transferIn },
    updatedAccounts: { fromAccount: updatedAccount, toAccount: dest } };
}

const handle = transfer => async (req, res) => {
  try {
    const p = parse(req, transfer);
    const session = await mongoose.startSession();
    let response;
    try {
      await session.withTransaction(async () => { response = await post(p, req.user, session); });
    } catch (error) {
      if (error.code !== 11000) throw error;
      response = await replay(p, null);
      if (!response) throw error;
    } finally {
      await session.endSession();
    }
    return res.status(response.replayed ? 200 : 201).json(response);
  } catch (error) { return failure(res, error); }
};

async function reverseTransaction(req, res) {
  try {
    check(req.user?.role === "Admin", "Administrator access required.", 403);
    check(typeof req.body?.reason === "string", "Enter a reversal reason.");
    const data = await reverseBankingTransaction({
      transactionNumber: req.params.transactionNumber, reason: req.body.reason,
      user: { ...req.user, id: req.user.userId || req.user.id }
    });
    return res.json({ success: true, message: "Banking reversal posted.", data });
  } catch (error) { return failure(res, error); }
}

module.exports = { getTransactions, createTransaction: handle(false), createTransfer: handle(true), reverseTransaction };