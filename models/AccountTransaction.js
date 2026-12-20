const mongoose = require("mongoose");

const accountTransactionSchema = new mongoose.Schema(
  {
    transactionNumber: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

        paymentRequestId: {
      type: String,
      default: undefined,
      trim: true,
      immutable: true,
    },

    paymentRequestHash: {
      type: String,
      default: "",
      immutable: true,
    },

    paymentRequestActorId: {
      type: String,
      default: "",
      immutable: true,
    },

    paymentRequestChannel: {
      type: String,
            enum: ["", "POS", "Invoices", "Shopping Assistance", "Banking",],
      default: "",
      immutable: true,
    },

        paymentRequestResult: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
      select: false,
    },

        branch: {
      type: String,
      default: "",
      trim: true,
      index: true,
    },

    cashierUserId: {
      type: String,
      default: "",
    },

    cashierName: {
      type: String,
      default: "",
    },

    accountNumber: {
      type: String,
      required: true,
      index: true,
    },

    accountName: {
      type: String,
      required: true,
    },

    linkedChartAccountCode: {
      type: String,
      default: "",
      index: true,
    },

    journalEntryNumber: {
      type: String,
      default: "",
      index: true,
    },

        freightInvoiceNumber: {
      type: String,
      default: "",
      index: true,
    },


    ledgerReference: {
      type: String,
      default: "",
    },

    transactionType: {
      type: String,
      enum: [
        "Deposit",
        "Owner Deposit",
        "Withdrawal",
        "Owner Drawing",
        "Transfer In",
        "Transfer Out",
        "Invoice Payment",
        "Expense Payment",
        "Credit Card Payment",
        "Credit Card Charge",
        "Payroll Payment",
        "Tax Payment",
        "Employee Advance Payment",
        "Employee Advance Recovery",
        "Bank Fee",
        "Interest Income",
        "Interest Expense",
        "Adjustment",
        "Customer Purchase",
        "Customer Purchase Repayment",
        "Customer Purchase Refund",
        "Customer Purchase Reversal",
        "Banking Reversal",
      ],
      required: true,
      index: true,
    },

        transactionDirection: {
      type: String,
      enum: ["", "Deposit", "Withdrawal"],
      default: "",
      index: true,
    },

    amount: {
      type: Number,
      required: true,
    },

    paymentMethod: {
      type: String,
      default: "",
    },

    amountTendered: {
      type: Number,
      default: 0,
    },

    changeGiven: {
      type: Number,
      default: 0,
    },

    reference: {
      type: String,
      default: "",
      index: true,
    },

    notes: {
      type: String,
      default: "",
    },

        transactionDate: {
      type: Date,
      default: Date.now,
      index: true,
    },

    // Banking transaction reversal tracking
    isReversed: {
      type: Boolean,
      default: false,
      index: true,
    },

    isReversal: {
      type: Boolean,
      default: false,
      index: true,
    },

    reversalOfTransactionNumber: {
      type: String,
      default: undefined,
      trim: true,
      immutable: true,
    },

    reversalTransactionNumber: {
      type: String,
      default: "",
      trim: true,
    },

    reversalJournalEntryNumber: {
      type: String,
      default: "",
      trim: true,
    },

    reversalReason: {
      type: String,
      default: "",
      trim: true,
      maxlength: 1000,
    },

    reversedBy: {
      type: String,
      default: "",
    },

    reversedByUserId: {
      type: String,
      default: "",
    },

    reversedAt: {
      type: Date,
      default: null,
    },

    reversalDate: {
      type: String,
      default: "",
    },

    entityId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },

    entityCode: {
      type: String,
      default: "",
      trim: true,
      index: true,
    },

    cleared: {
      type: Boolean,
      default: false,
      index: true,
    },

    clearedDate: {
      type: String,
      default: "",
    },

    reconciled: {
      type: Boolean,
      default: false,
      index: true,
    },

    reconciliationNumber: {
      type: String,
      default: "",
      index: true,
    },

    reconciliationDate: {
      type: String,
      default: "",
    },

    statementDate: {
      type: String,
      default: "",
    },

    reconciledBy: {
      type: String,
      default: "",
    },

        lockedByReconciliation: {
      type: Boolean,
      default: false,
    },

    adjustmentBatchNumber: {
      type: String,
      default: "",
      index: true,
    },

    adjustmentReason: {
      type: String,
      default: "",
    },

        adjustmentType: {
      type: String,
      default: "",
    },

    customerPurchaseNumber: {
      type: String,
      default: "",
      index: true,
    },

    customerEkonId: {
      type: String,
      default: "",
      index: true,
    },

    customerName: {
      type: String,
      default: "",
    },

        taxNumber: {
      type: String,
      default: "",
      trim: true,
      index: true,
    },

    taxType: {
      type: String,
      default: "",
      trim: true,
      index: true,
    },

    taxPeriodKey: {
      type: String,
      default: "",
      trim: true,
      index: true,
    },

    invoiceNumber: {
      type: String,
      default: "",
      index: true,
    },

    trackingNumber: {
      type: String,
      default: "",
      index: true,
    },

    merchant: {
      type: String,
      default: "",
    },

    transactionCurrency: {
      type: String,
      default: "JMD",
    },

    foreignCurrencyAmount: {
      type: Number,
      default: 0,
    },

    exchangeRate: {
      type: Number,
      default: 1,
    },
  },
  {
    timestamps: true,
  }
);

accountTransactionSchema.index(
  { paymentRequestId: 1 },
  {
    name: "unique_payment_request_id",
    unique: true,
    partialFilterExpression: {
      paymentRequestId: { $type: "string" },
    },
  }
);

// Allow only one reversal per original transaction.
accountTransactionSchema.index(
  { reversalOfTransactionNumber: 1 },
  {
    name: "unique_banking_transaction_reversal",
    unique: true,
    partialFilterExpression: {
      reversalOfTransactionNumber: {
        $type: "string",
      },
    },
  }
);

module.exports = mongoose.model(
  "AccountTransaction",
  accountTransactionSchema
);