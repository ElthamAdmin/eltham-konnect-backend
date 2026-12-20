const { postJournalEntry } = require("./journalService");
const templates = require("./transactionTemplates");
const { roundMoney } = require("./money");
const {
  resolveEntityPostingContext,
} = require("../entityPostingContextService");

const getUserName = (user) =>
  user?.fullName || user?.name || user?.email || "System User";

const formatDateInJamaica = (date) => {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Jamaica",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  const parts = formatter.formatToParts(date);

  const year = parts.find(
    (part) => part.type === "year"
  )?.value;

  const month = parts.find(
    (part) => part.type === "month"
  )?.value;

  const day = parts.find(
    (part) => part.type === "day"
  )?.value;

  return `${year}-${month}-${day}`;
};

const todayYMD = () =>
  formatDateInJamaica(new Date());

const normalizePostingDate = (dateValue) => {
  if (!dateValue) {
    return todayYMD();
  }

  const normalizedValue =
    String(dateValue).trim();

  /*
   * Preserve date-only accounting values exactly.
   * Parsing YYYY-MM-DD as a JavaScript Date treats
   * it as UTC and can shift it to the previous day
   * in Jamaica.
   */
  if (
    /^\d{4}-\d{2}-\d{2}$/.test(
      normalizedValue
    )
  ) {
    return normalizedValue;
  }

  const date = new Date(dateValue);

  if (Number.isNaN(date.getTime())) {
    return todayYMD();
  }

  return formatDateInJamaica(date);
};

const postCustomerInvoice = async ({
  invoice,
  user,
  session = null,
}) => {
  const amount = roundMoney(
    invoice.finalTotal ||
      invoice.balanceDue ||
      0
  );

  const entityContext =
    await resolveEntityPostingContext({
      source: invoice,

      sourceName:
        `Invoice ${invoice.invoiceNumber}`,

      session,
    });

  const entryDate =
    normalizePostingDate(
      invoice.createdAt ||
        invoice.invoiceDate
    );

  return postJournalEntry({
    ...entityContext,

    reportingPeriodKey:
      entryDate.slice(0, 7),

    entryDate,

    memo:
      `Invoice created for ${invoice.customerName}`,

    reference:
      invoice.invoiceNumber,

    sourceModule: "Invoices",

    createdBy:
      getUserName(user),

    session,

    lines:
      templates.buildCustomerInvoiceLines({
        amount,
      }),
  });
};

const receiveInvoicePayment = async ({
  invoice,
  receivingAccount,
  amount,
  paymentDate,
  user,
  session = null,
}) => {
  if (!invoice) {
    throw new Error(
      "An invoice is required to post a payment."
    );
  }

  const paymentAmount = roundMoney(
    amount || invoice.balanceDue || invoice.finalTotal || 0
  );

  const hasEntityCode = Boolean(
    String(invoice.entityCode || "").trim() ||
      String(
        invoice.entitySnapshot?.entityCode || ""
      ).trim()
  );

  const entityContext =
    invoice.invoiceSource === "Storage" || hasEntityCode
      ? await resolveEntityPostingContext({
          source: invoice,
          sourceName: `Invoice ${invoice.invoiceNumber}`,
        })
      : {};

  return postJournalEntry({
    session,
    entryDate: normalizePostingDate(
      paymentDate || new Date()
    ),

    memo:
      `Invoice payment received from ` +
      `${invoice.customerName}`,

    reference: invoice.invoiceNumber,
    sourceModule: "Invoices",

    ...entityContext,

    createdBy: getUserName(user),

    lines: templates.buildInvoicePaymentLines({
      receivingAccount,
      amount: paymentAmount,
    }),
  });
};

const postVendorBill = async ({
  payable,
  expenseAccountCode,
  amount,
  user,
  session = null,
}) => {
  const billAmount = roundMoney(amount || payable.amount || 0);

    return postJournalEntry({
    session,
    entryDate: normalizePostingDate(payable.payableDate),
    memo: `Vendor bill from ${payable.vendorName}`,
    reference: payable.payableNumber,
    sourceModule: "Accounts Payable",
    createdBy: getUserName(user),
    lines: templates.buildVendorBillLines({
      expenseAccountCode,
      amount: billAmount,
      description: payable.description || `Vendor bill ${payable.payableNumber}`,
    }),
  });
};

const payVendorBill = async ({
  payable,
  paymentAccount,
  amount,
  paymentDate,
  paymentReference,
  user,
  session = null,
}) => {
  const paymentAmount = roundMoney(amount || payable.balanceDue || 0);

    return postJournalEntry({
    session,
    entryDate: normalizePostingDate(paymentDate),
    memo: `Payment to ${payable.vendorName} for ${payable.payableNumber}`,
    reference: paymentReference || payable.payableNumber,
    sourceModule: "Accounts Payable",
    createdBy: getUserName(user),
    lines: templates.buildVendorPaymentLines({
      paymentAccount,
      amount: paymentAmount,
      description: `AP payment ${payable.payableNumber}`,
    }),
  });
};

const postOwnerDeposit = async ({
  financialAccount,
  amount,
  reference,
  notes,
  transactionDate,
  user,
  session = null,
}) => {
  const entryDate = normalizePostingDate(transactionDate);

  const { operatingEntity } = require(
    "../operatingEntityService"
  );

  const entity = await operatingEntity(
    entryDate,
    session
  );

  return postJournalEntry({
    session,
    entryDate,
    entityId: entity.entityId,
    entityCode: entity.entityCode,
    entitySnapshot: entity.entitySnapshot,
    reportingPeriodKey: entryDate.slice(0, 7),
    memo: `Owner deposit into ${financialAccount.accountName}`,
    reference: reference || "Owner Deposit",
    sourceModule: "Banking",
    createdBy: getUserName(user),
    lines: templates.buildOwnerDepositLines({
      financialAccount,
      amount,
      notes,
    }),
  });
};

const postOwnerDrawing = async ({
  financialAccount,
  amount,
  reference,
  notes,
  transactionDate,
  user,
  session = null,
}) => {
  const entryDate = normalizePostingDate(transactionDate);

  const { operatingEntity } = require(
    "../operatingEntityService"
  );

  const entity = await operatingEntity(
    entryDate,
    session
  );

  return postJournalEntry({
    session,
    entryDate,
    entityId: entity.entityId,
    entityCode: entity.entityCode,
    entitySnapshot: entity.entitySnapshot,
    reportingPeriodKey: entryDate.slice(0, 7),
    memo: `Owner drawing from ${financialAccount.accountName}`,
    reference: reference || "Owner Drawing",
    sourceModule: "Banking",
    createdBy: getUserName(user),
    lines: templates.buildOwnerDrawingLines({
      financialAccount,
      amount,
      notes,
    }),
  });
};

const transferFunds = async ({
  fromAccount,
  toAccount,
  amount,
  reference,
  notes,
  transactionDate,
  user,
  session = null,
}) => {
  const entryDate = normalizePostingDate(transactionDate);

  const { operatingEntity } = require(
    "../operatingEntityService"
  );

  const entity = await operatingEntity(
    entryDate,
    session
  );

  return postJournalEntry({
    session,
    entryDate,
    entityId: entity.entityId,
    entityCode: entity.entityCode,
    entitySnapshot: entity.entitySnapshot,
    reportingPeriodKey: entryDate.slice(0, 7),
    memo:
      reference ||
      `Transfer ${fromAccount.accountName} to ${toAccount.accountName}`,
    reference: reference || "Account Transfer",
    sourceModule: "Banking",
    createdBy: getUserName(user),
    lines: templates.buildTransferLines({
      fromAccount,
      toAccount,
      amount,
      notes,
    }),
  });
};

const postExpensePayment = async ({
  expenseAccountCode,
  paymentAccount,
  amount,
  description,
  reference,
  expenseDate,
  transactionDate,
  user,
  session = null,
}) => {
  const {
    operatingEntity,
  } = require(
    "../operatingEntityService"
  );

  const entryDate =
    normalizePostingDate(
      expenseDate || transactionDate
    );

  const entityContext =
    await operatingEntity(
      entryDate,
      session
    );

  return postJournalEntry({
    entityId:
      entityContext.entityId,

    entityCode:
      entityContext.entityCode,

    entitySnapshot:
      entityContext.entitySnapshot,

    reportingPeriodKey:
      entryDate.slice(0, 7),

    entryDate,

    memo:
      description ||
      "Expense payment",

    reference:
      reference || "Expense",

    sourceModule: "Expenses",

    createdBy:
      getUserName(user),

    session,

    lines:
      templates.buildExpensePaymentLines({
        expenseAccountCode,
        paymentAccount,
        amount,
        description,
      }),
  });
};

const postEmployeeAdvanceFunding = async ({
  paymentAccount,
  amount,
  advanceNumber,
  employeeId,
  employeeName,
  description,
  advanceDate,
  user,
}) => {
  return postJournalEntry({
    entryDate: normalizePostingDate(advanceDate),
    memo:
      description ||
      `Employee advance funded for ${employeeName || employeeId}`,
    reference: advanceNumber,
    sourceModule: "Payroll",
    createdBy: getUserName(user),
    lines: templates.buildEmployeeAdvanceFundingLines({
      paymentAccount,
      amount,
      advanceNumber,
      employeeId,
      employeeName,
      description,
    }),
  });
};

const postPayrollPayment = async ({
  paymentAccount,
  payroll,
  paymentDate,
  user,
  session = null,
}) => {
    const entityContext =
    await resolveEntityPostingContext({
      source: payroll,

      sourceName:
        `Payroll ${payroll.payrollNumber}`,

      session,
    });
  return postJournalEntry({
      ...entityContext,

  reportingPeriodKey:
    payroll.payPeriod,

  session,
    entryDate: normalizePostingDate(
      paymentDate || payroll.paymentDate || payroll.payDate
    ),
    memo: `Payroll payment for ${payroll.employeeName}`,
    reference: payroll.payrollNumber || `Payroll ${payroll.payPeriod}`,
    sourceModule: "Payroll",
    createdBy: getUserName(user),
    lines: templates.buildPayrollPaymentLines({
      paymentAccount,
      grossPay: payroll.grossPay,
      nisEmployee: payroll.nisEmployee,
      nhtEmployee: payroll.nhtEmployee,
      educationTax: payroll.educationTax,
      incomeTax: payroll.incomeTax,
      pensionEmployee: payroll.pensionEmployee,
      nisEmployer: payroll.nisEmployer,
      nhtEmployer: payroll.nhtEmployer,
      educationTaxEmployer: payroll.educationTaxEmployer,
      heartEmployer: payroll.heartEmployer,
      advanceRecovery: payroll.advanceRecovery,
      netPay: payroll.netPay,
      employeeName: payroll.employeeName,
    }),
  });
};

const postTaxLiabilityPayment = async ({
  taxRecord,
  paymentAccount,
  amount,
  paymentDate,
  paymentReference,
  user,
  session = null,
}) => {
  const paymentAmount = roundMoney(amount);

  const entityContext =
    await resolveEntityPostingContext({
      session,
      source: taxRecord,
      sourceName:
        `TaxRecord ${taxRecord.taxNumber}`,
    });

  return postJournalEntry({
    session,

    entryDate: normalizePostingDate(
      paymentDate || new Date()
    ),

    memo:
      `${taxRecord.taxType} payment for ` +
      `${
        taxRecord.periodKey ||
        taxRecord.periodStart
      }`,

    reference:
      paymentReference ||
      taxRecord.taxNumber,

    sourceModule: "Tax Center",

    ...entityContext,

    reportingPeriodKey:
      taxRecord.periodKey || "",

    createdBy: getUserName(user),

    lines:
      templates.buildTaxLiabilityPaymentLines({
        paymentAccount,
        taxType: taxRecord.taxType,
        amount: paymentAmount,

        description:
          `${taxRecord.taxType} liability payment ` +
          `${taxRecord.taxNumber}`,
      }),
  });
};


const postGctFilingSettlement = async ({
  filingPeriod,
  postingDate,
  user,
  session = null,
}) => {
  if (!filingPeriod) {
    throw new Error(
      "A GCT filing period is required."
    );
  }

  if (
    filingPeriod.calculationMode !==
      "Compliance" ||
    filingPeriod.registrationStatus !==
      "Registered" ||
    !filingPeriod.canFileReturn
  ) {
    throw new Error(
      "Only a registered Compliance GCT filing period can post a settlement journal."
    );
  }

  const lines =
    templates.buildGctFilingSettlementLines({
      outputGct:
        filingPeriod.outputGct,

      inputGctCredit:
        filingPeriod.inputGctCredit,

      description:
        `GCT filing settlement ${filingPeriod.filingNumber}`,
    });

  if (lines.length === 0) {
    return null;
  }

  const entityContext =
    await resolveEntityPostingContext({
      session,
      source: filingPeriod,
      sourceName:
        `GCT filing ${filingPeriod.filingNumber}`,
    });

  return postJournalEntry({
    session,

    entryDate: normalizePostingDate(
      postingDate ||
        filingPeriod.periodEnd ||
        new Date()
    ),

    memo:
      `GCT input credit offset for ` +
      `${filingPeriod.periodKey}`,

    reference:
      filingPeriod.filingNumber,

    sourceModule: "Tax Center",

    ...entityContext,

    reportingPeriodKey:
      filingPeriod.periodKey || "",

    createdBy: getUserName(user),

    lines,
  });
};



const postCustomerPurchase = async ({
  purchase,
  paymentAccount,
  user,
  session = null,
}) => {
  const baseCurrencyAmount = roundMoney(
    purchase.baseCurrencyAmount ||
      Number(purchase.purchaseAmount || 0) *
        Number(purchase.exchangeRate || 1)
  );

    return postJournalEntry({
    session,
    entryDate: normalizePostingDate(purchase.purchaseDate),
    memo: `Customer purchase for ${purchase.customerName} from ${purchase.merchant}`,
    reference: purchase.purchaseNumber,
    sourceModule: "Customer Purchases",
    createdBy: getUserName(user),
    lines: templates.buildCustomerPurchaseFundingLines({
      paymentAccount,
      amount: baseCurrencyAmount,
      description: `${purchase.purchaseNumber} - ${purchase.customerName} - ${purchase.merchant}`,
    }),
  });
};

const postDirectCustomerPurchaseRepayment = async ({
  purchase,
  receivingAccount,
  amountReceived,
  allocation,
  paymentDate,
  user,
  session,
}) => {
  if (!purchase?.purchaseNumber) {
    throw new Error("Select a purchase before recording a repayment.");
  }

  if (purchase.invoiceNumber || purchase.invoiceHistory?.length) {
    throw new Error("Record this repayment through the linked invoice.");
  }

  if (!session?.inTransaction()) {
    throw new Error("A purchase repayment requires an active transaction.");
  }

  const lines = templates.buildDirectCustomerPurchaseRepaymentLines({
    recoverableAmount: allocation?.recoverableAmount,
    shoppingServiceFee: allocation?.shoppingServiceFee,
    shippingRevenue: allocation?.shippingRevenue,
    deliveryRevenue: allocation?.deliveryRevenue,
    otherServiceRevenue: allocation?.otherServiceRevenue,
    receivingAccount,
    amountReceived,
  });

  return postJournalEntry({
    session,
    entryDate: normalizePostingDate(paymentDate),
    memo: `Shopping assistance repayment from ${purchase.customerName}`,
    reference: purchase.purchaseNumber,
    sourceModule: "Customer Purchases",
    createdBy: getUserName(user),
    lines,
  });
};

const refundCustomerPurchase = async ({
  purchase,
  paymentAccount,
  refundAmount,
  refundDate,
  user,
}) => {
  const amount = roundMoney(
    refundAmount || purchase.baseCurrencyAmount || 0
  );

  return postJournalEntry({
    entryDate: normalizePostingDate(refundDate || new Date()),
    memo: `Customer purchase refund for ${purchase.customerName}`,
    reference: purchase.purchaseNumber,
    sourceModule: "Customer Purchases",
    createdBy: getUserName(user),
    lines: templates.buildCustomerPurchaseRefundLines({
      paymentAccount,
      amount,
      description: `${purchase.purchaseNumber} refund from ${purchase.merchant}`,
    }),
  });
};

const postCustomerPurchaseRecoveryInvoice = async ({
    entityId = null,
  entityCode = "",
  entitySnapshot = null,
  customerName,
  invoiceNumber,
  recoverableAmount,
  shoppingServiceFee,
  shippingRevenue,
  deliveryRevenue,
  otherServiceRevenue,
  invoiceDate,
  user,
    session = null,
}) => {
  return postJournalEntry({
      entityId,
  entityCode,
  entitySnapshot,

  reportingPeriodKey:
    normalizePostingDate(invoiceDate)
      .slice(0, 7),
        session,
    entryDate: normalizePostingDate(
      invoiceDate || new Date()
    ),
    memo: `Customer purchase recovery invoice for ${
      customerName || "customer"
    }`,
    reference: invoiceNumber,
    sourceModule: "Customer Purchases",
    createdBy: getUserName(user),
    lines:
      templates.buildCustomerPurchaseRecoveryInvoiceLines({
        recoverableAmount,
        shoppingServiceFee,
        shippingRevenue,
        deliveryRevenue,
        otherServiceRevenue,
      }),
  });
};

const postIncomeTaxAssessment = async ({
  estimate,
  user,
  session = null,
}) => {
  if (!estimate) {
    throw new Error(
      "An income-tax estimate is required."
    );
  }

  const amount = roundMoney(
    estimate.estimatedTaxDue || 0
  );

  if (amount <= 0) {
    return null;
  }

  const entityContext =
    await resolveEntityPostingContext({
      session,
      source: estimate,
      sourceName:
        `Income-tax estimate ${estimate.estimateNumber}`,
    });

  return postJournalEntry({
    session,

    entryDate: normalizePostingDate(
      estimate.filedDate ||
        estimate.submittedAt ||
        estimate.periodEnd
    ),

    memo:
      `Income-tax assessment for ` +
      `${estimate.entityCode}, period ` +
      `${estimate.periodKey}`,

    reference:
      estimate.estimateNumber,

    sourceModule: "Tax Center",

    ...entityContext,

    reportingPeriodKey:
      estimate.periodKey || "",

    createdBy: getUserName(user),

    lines:
      templates.buildIncomeTaxAssessmentLines({
        incomeTaxType:
          estimate.incomeTaxType,

        amount,

        entityCode:
          estimate.entityCode,

        periodKey:
          estimate.periodKey,

        description:
          `Income-tax assessment ${estimate.estimateNumber}`,
      }),
  });
};

const postBadDebtWriteOff = async ({
  invoice,
  amount,
  postingDate,
  user,
}) => {
  if (!invoice) {
    throw new Error("An invoice is required for a bad-debt write-off.");
  }

  const writeOffAmount = roundMoney(
    amount || invoice.writeOffAmount || invoice.balanceDue || 0
  );

  return postJournalEntry({
    entryDate: normalizePostingDate(postingDate || new Date()),
    memo: `Bad debt write-off for ${invoice.customerName}`,
    reference: invoice.invoiceNumber,
    sourceModule: "Accounts Receivable",
    createdBy: getUserName(user),
    lines: templates.buildBadDebtWriteOffLines({
      amount: writeOffAmount,
      invoiceNumber: invoice.invoiceNumber,
      customerName: invoice.customerName,
    }),
  });
};


module.exports = {
  postCustomerInvoice,
  receiveInvoicePayment,
  postVendorBill,
  payVendorBill,
  postOwnerDeposit,
  postOwnerDrawing,
  transferFunds,
  postExpensePayment,
  postEmployeeAdvanceFunding,
  postPayrollPayment,
  postTaxLiabilityPayment,
  postIncomeTaxAssessment,
  postGctFilingSettlement,
  postCustomerPurchase,
  postDirectCustomerPurchaseRepayment,
  refundCustomerPurchase,
  postCustomerPurchaseRecoveryInvoice,
   postBadDebtWriteOff,
};