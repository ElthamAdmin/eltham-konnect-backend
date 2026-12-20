const mongoose = require("mongoose");
const { randomUUID } = require("crypto");

const AccountTransaction = require("../models/AccountTransaction");
const FinancialAccount = require("../models/FinancialAccount");
const JournalEntry = require("../models/JournalEntry");
const GeneralLedgerTransaction = require(
  "../models/GeneralLedgerTransaction"
);
const ChartOfAccount = require("../models/ChartOfAccount");

const {
  postJournalEntry,
} = require("./accountingEngine/journalService");

const {
  buildBankingReversalLines,
} = require("./accountingEngine/transactionTemplates");

const {
  roundMoney,
} = require("./accountingEngine/money");

const fail = (message, statusCode = 409) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
};

const reverseBankingTransaction = async ({
  transactionNumber,
  reason,
  user,
}) => {
  if (user?.role !== "Admin") {
    fail("Only administrators can reverse transactions.", 403);
  }

  const cleanReason = String(reason || "").trim();

  if (cleanReason.length < 10 || cleanReason.length > 1000) {
    fail(
      "Enter a reversal reason between 10 and 1000 characters.",
      400
    );
  }

  if (
    typeof transactionNumber !== "string" ||
    !transactionNumber.trim()
  ) {
    fail("Transaction number is required.", 400);
  }

  const actor =
    user.fullName ||
    user.name ||
    user.email ||
    "Administrator";

  const actorId = String(user._id || user.id || "");

  const session = await mongoose.startSession();

  try {
    let result;

    await session.withTransaction(async () => {
      const original = await AccountTransaction.findOne({
        transactionNumber: transactionNumber.trim(),
      }).session(session);

      if (!original) {
        fail("Original transaction not found.", 404);
      }

      if (
        original.isReversed ||
        original.isReversal ||
        original.reversalTransactionNumber
      ) {
        fail("This transaction cannot be reversed again.");
      }

      if (
        original.reconciled ||
        original.cleared ||
        original.lockedByReconciliation ||
        original.reconciliationNumber
      ) {
        fail("Reconciled or cleared transactions cannot be reversed.");
      }

      const existingReversal =
        await AccountTransaction.findOne({
          reversalOfTransactionNumber:
            original.transactionNumber,
        }).session(session);

      if (existingReversal) {
        fail("A reversal already exists for this transaction.");
      }

      const account = await FinancialAccount.findOne({
        accountNumber: original.accountNumber,
        status: "Active",
      }).session(session);

      if (!account) {
        fail("Active financial account not found.");
      }

      if (!["Cash", "Bank"].includes(account.accountType)) {
        fail("Only cash and bank accounts are supported.");
      }

      if (
        account.currency !== "JMD" ||
        original.transactionCurrency !== "JMD"
      ) {
        fail("Only JMD transactions are supported.");
      }

      if (!original.journalEntryNumber) {
        fail("Original journal link is missing.");
      }

      const journal = await JournalEntry.findOne({
        entryNumber: original.journalEntryNumber,
      }).session(session);

      if (!journal) {
        fail("Original journal entry not found.");
      }

      if (
        journal.status !== "Posted" ||
        journal.sourceModule !== "Banking" ||
        journal.reversalEntryNumber ||
        journal.locked
      ) {
        fail("The original journal cannot be reversed.");
      }

      const linkedTransactions =
        await AccountTransaction.countDocuments({
          journalEntryNumber: journal.entryNumber,
        }).session(session);

      if (linkedTransactions !== 1) {
        fail("Journal has multiple transaction links. Review required.");
      }

      const ledgerRows =
        await GeneralLedgerTransaction.find({
          entryNumber: journal.entryNumber,
        }).session(session);

      const lines = buildBankingReversalLines({
        transaction: original,
        journal,
        ledgerRows,
        financialAccount: account,
      });

      const chartAccount = await ChartOfAccount.findOne({
        accountCode: account.linkedChartAccountCode,
        status: "Active",
      }).session(session);

      if (!chartAccount || chartAccount.normalBalance !== "Debit") {
        fail("Invalid cash or bank chart account.");
      }

      const linkedAccounts =
        await FinancialAccount.countDocuments({
          linkedChartAccountCode:
            account.linkedChartAccountCode,
        }).session(session);

      if (linkedAccounts !== 1) {
        fail("Multiple financial accounts share this chart account.");
      }

      if (
        roundMoney(account.currentBalance) !==
        roundMoney(chartAccount.currentBalance)
      ) {
        fail("Financial and chart balances differ. Review required.");
      }

      const drawing = [
        "Withdrawal",
        "Owner Drawing",
      ].includes(original.transactionType);

      const balanceBefore = roundMoney(
        account.currentBalance
      );

      const expectedBalance = roundMoney(
        balanceBefore +
          (drawing ? original.amount : -original.amount)
      );

      if (!drawing && expectedBalance < 0) {
        fail("Insufficient funds to reverse this deposit.");
      }

      const reversalDate = journal.entryDate;
      const now = new Date();

      const reversalNumber = `TRN-REV-${randomUUID()}`;

      const reversalReference =
        `REV-${original.transactionNumber}`;

      const branch = journal.branch || "";

      const reversal = await postJournalEntry({
        session,
        entryDate: reversalDate,
        reference: reversalReference,
        sourceModule: "Banking Reversal",
        memo:
          `Reversal of ${original.transactionNumber}. ` +
          cleanReason,
        entityId: journal.entityId || null,
        entityCode: journal.entityCode || "",
        entitySnapshot: journal.entitySnapshot || null,
        reportingPeriodKey:
          journal.reportingPeriodKey ||
          reversalDate.slice(0, 7),
        createdBy: actor,
        lines,
      });

      reversal.entryKind = "Banking Reversal";
      reversal.branch = branch;
      reversal.postedBy = actor;
      reversal.postedAt = now;
      reversal.locked = true;
      reversal.sourceDocumentType = "JournalEntry";
      reversal.sourceDocumentNumber = journal.entryNumber;
      reversal.sourceDocumentId = String(journal._id);

      await reversal.save({ session });

      for (const line of lines) {
        const updatedLedger =
          await GeneralLedgerTransaction.updateOne(
            {
              entryNumber: reversal.entryNumber,
              accountCode: line.accountCode,
              debit: line.debit,
              credit: line.credit,
            },
            {
              $set: {
                isReversal: true,
                reversedLedgerNumber:
                  line.reversedLedgerNumber,
                branch,
                postedBy: actor,
                postedAt: now,
                locked: true,
                sourceDocumentType: "JournalEntry",
                sourceDocumentNumber: journal.entryNumber,
                sourceDocumentId: String(journal._id),
              },
            },
            { session }
          );

        if (updatedLedger.matchedCount !== 1) {
          fail("Unable to link the reversal ledger lines.");
        }
      }

      journal.status = "Reversed";
      journal.reversedBy = actor;
      journal.reversedAt = now;
      journal.reversalEntryNumber = reversal.entryNumber;
      journal.reversalReason = cleanReason;
      journal.locked = true;

      await journal.save({ session });

      await AccountTransaction.create(
        [
          {
            transactionNumber: reversalNumber,
            accountNumber: account.accountNumber,
            accountName: account.accountName,
            linkedChartAccountCode:
              account.linkedChartAccountCode,

            journalEntryNumber: reversal.entryNumber,
            ledgerReference: reversal.entryNumber,

            transactionType: "Banking Reversal",
            transactionDirection:
              drawing ? "Deposit" : "Withdrawal",

            amount: original.amount,
            transactionCurrency: "JMD",
            exchangeRate: 1,

            transactionDate: new Date(
              `${reversalDate}T00:00:00.000Z`
            ),

            reference: reversalReference,
            notes: cleanReason,

            branch,
            entityId: journal.entityId || null,
            entityCode: journal.entityCode || "",

            cashierName: actor,
            cashierUserId: actorId,

            isReversal: true,
            reversalOfTransactionNumber:
              original.transactionNumber,

            reversalReason: cleanReason,
            reversedBy: actor,
            reversedByUserId: actorId,
            reversedAt: now,
            reversalDate,
          },
        ],
        { session }
      );

      original.isReversed = true;
      original.reversalTransactionNumber = reversalNumber;
      original.reversalJournalEntryNumber =
        reversal.entryNumber;
      original.reversalReason = cleanReason;
      original.reversedBy = actor;
      original.reversedByUserId = actorId;
      original.reversedAt = now;
      original.reversalDate = reversalDate;

      await original.save({ session });

      const updatedAccount = await FinancialAccount.findOne({
        accountNumber: account.accountNumber,
      }).session(session);

      if (
        !updatedAccount ||
        roundMoney(updatedAccount.currentBalance) !==
          expectedBalance
      ) {
        fail("Balance verification failed. Reversal cancelled.");
      }

      result = {
        originalTransactionNumber:
          original.transactionNumber,
        reversalTransactionNumber: reversalNumber,
        originalJournalEntry: journal.entryNumber,
        reversalJournalEntry: reversal.entryNumber,
        accountNumber: account.accountNumber,
        accountName: account.accountName,
        amount: original.amount,
        balanceBefore,
        balanceAfter: updatedAccount.currentBalance,
        reversalDate,
        reversedBy: actor,
      };
    });

    return result;
  } catch (error) {
    if (error.code === 11000) {
      fail("A duplicate reversal was prevented.");
    }

    throw error;
  } finally {
    await session.endSession();
  }
};

module.exports = {
  reverseBankingTransaction,
};