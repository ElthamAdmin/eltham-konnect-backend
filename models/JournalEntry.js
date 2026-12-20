const mongoose = require("mongoose");

const journalEntryLineSchema = new mongoose.Schema({
  accountCode: {
    type: String,
    required: true,
  },

  accountName: {
    type: String,
    required: true,
  },

  debit: {
    type: Number,
    default: 0,
  },

  credit: {
    type: Number,
    default: 0,
  },

  description: {
    type: String,
    default: "",
  },
});

const journalEntrySchema = new mongoose.Schema(
  {
    entryNumber: {
      type: String,
      required: true,
      unique: true,
    },

        entryKind: {
      type: String,
      enum: ["", "Manual", "Opening Balance", "Manual Reversal", "Banking Reversal"],
      default: "",
    },

    manualRequestId: {
      type: String,
      default: undefined,
      immutable: true,
    },

    manualRequestHash: {
      type: String,
      default: "",
      immutable: true,
    },

    openingAccountCode: {
      type: String,
      default: undefined,
      immutable: true,
    },

    openingDetails: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
      immutable: true,
    },

    branch: {
      type: String,
      default: "",
    },

    entryDate: {
      type: String,
      required: true,
    },

    reference: {
      type: String,
      default: "",
    },

    sourceModule: {
      type: String,
      default: "",
    },

        adjustmentBatchNumber: {
      type: String,
      default: undefined,
      trim: true,
      immutable: true,
    },

    entityId: {
  type: mongoose.Schema.Types.ObjectId,
  ref: "BusinessEntity",
  default: null,
  index: true,
},

entityCode: {
  type: String,
  default: "",
  trim: true,
  index: true,
},

entitySnapshot: {
  type: mongoose.Schema.Types.Mixed,
  default: null,
},

reportingPeriodKey: {
  type: String,
  default: "",
  trim: true,
  index: true,
},

    memo: {
      type: String,
      default: "",
    },

    totalDebit: {
      type: Number,
      default: 0,
    },

    totalCredit: {
      type: Number,
      default: 0,
    },

    status: {
  type: String,
  enum: ["Draft", "Pending Approval", "Approved", "Posted", "Reversed"],
  default: "Posted",
},

sourceDocumentType: {
  type: String,
  default: "",
},

sourceDocumentNumber: {
  type: String,
  default: "",
},

sourceDocumentId: {
  type: String,
  default: "",
},

fiscalYear: {
  type: String,
  default: "",
},

accountingPeriod: {
  type: String,
  default: "",
},

postedBy: {
  type: String,
  default: "",
},

postedAt: {
  type: Date,
  default: null,
},

approvedBy: {
  type: String,
  default: "",
},

approvedAt: {
  type: Date,
  default: null,
},

reversedBy: {
  type: String,
  default: "",
},

reversedAt: {
  type: Date,
  default: null,
},

reversalEntryNumber: {
  type: String,
  default: "",
},

reversalReason: {
  type: String,
  default: "",
},

locked: {
  type: Boolean,
  default: false,
},

    lines: [journalEntryLineSchema],

    createdBy: {
      type: String,
      default: "",
    },
  },
  {
    timestamps: true,
  }
);

journalEntrySchema.index(
  { manualRequestId: 1 },
  {
    name: "unique_reviewed_journal_request",
    unique: true,
    partialFilterExpression: {
      manualRequestId: { $type: "string" },
    },
  }
);

journalEntrySchema.index(
  { openingAccountCode: 1 },
  {
    name: "unique_account_opening_entry",
    unique: true,
    partialFilterExpression: {
      openingAccountCode: { $type: "string" },
    },
  }
);

journalEntrySchema.index(
  { adjustmentBatchNumber: 1 },
  {
    name: "unique_financial_adjustment_batch_journal",
    unique: true,
    partialFilterExpression: {
      adjustmentBatchNumber: { $type: "string" },
    },
  }
);

// Prevent multiple banking reversals against
// the same original journal entry.
journalEntrySchema.index(
  { sourceDocumentNumber: 1 },
  {
    name: "unique_banking_reversal_journal",
    unique: true,
    partialFilterExpression: {
      entryKind: "Banking Reversal",
      sourceDocumentType: "JournalEntry",
      sourceDocumentNumber: { $type: "string" },
    },
  }
);

module.exports = mongoose.model(
  "JournalEntry",
  journalEntrySchema
);