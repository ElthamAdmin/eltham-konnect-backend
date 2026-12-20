const crypto = require("crypto");
const mongoose = require("mongoose");
const {
  assertCollectibleBalance,
} = require("../services/arBalanceService");
const POSCashDrawer = require("../models/POSCashDrawer");
const POSTransaction = require("../models/POSTransaction");
const Invoice = require("../models/Invoice");
const MarketplaceInvoice = require("../models/MarketplaceInvoice");
const Package = require("../models/Package");
const POSActionLog = require("../models/POSActionLog");
const POSShiftHandover = require("../models/POSShiftHandover");
const FinancialAccount = require("../models/FinancialAccount");
const AccountTransaction = require("../models/AccountTransaction");
const ChartOfAccount = require("../models/ChartOfAccount");
const {
  postJournalEntry,
  SYSTEM_ACCOUNTS,
} = require("../utils/generalLedgerPoster");
const {
  resolveEntityPostingContext,
} = require("../services/entityPostingContextService");

const {
  runPaymentOnce,
} = require("../services/paymentRequestService");

const {
  applyPackageStatusDetails,
} = require("./packageController");

const {
  syncCustomerPurchaseFromPackage,
  allocateInvoicePaymentToPurchases,
} = require("../services/customerPurchaseIntegrationService");


const roundMoney = (value) =>
  Math.round(
    (
      Number(value || 0) +
      Number.EPSILON
    ) * 100
  ) / 100;

const moneyLabel = (value) =>
  `JMD ${Number(
    value || 0
  ).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const getUserId = (req) =>
  req.user?.userId ||
  req.user?._id ||
  "";

const getUserName = (req) =>
  req.user?.fullName || req.user?.name || req.user?.email || "System User";

const getUserBranch = (req) => req.user?.branch || "Eltham Park Mainstore";

const getDateString = () => {
  const now = new Date();

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Jamaica",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);

  const year = parts.find((p) => p.type === "year").value;
  const month = parts.find((p) => p.type === "month").value;
  const day = parts.find((p) => p.type === "day").value;

  return `${year}-${month}-${day}`;
};

const updateDrawerTotals = async ({
  drawer,
  paymentMethod,
  amount,
  session = null,
}) => {
const saleAmount = roundMoney(amount);

  if (paymentMethod === "Cash") {
    drawer.totalCashSales += saleAmount;
    drawer.expectedCash += saleAmount;
  } else if (paymentMethod === "Card") {
    drawer.totalCardSales += saleAmount;
  } else if (paymentMethod === "Bank Transfer") {
    drawer.totalTransferSales += saleAmount;
  } else {
    drawer.totalOtherSales += saleAmount;
  }

  drawer.totalSales =
    Number(drawer.totalCashSales || 0) +
    Number(drawer.totalCardSales || 0) +
    Number(drawer.totalTransferSales || 0) +
    Number(drawer.totalOtherSales || 0);

  await drawer.save(session ? { session } : {});
};

const getOpenDrawer = async (req, res) => {
  try {
    const drawer = await POSCashDrawer.findOne({
      openedByUserId: getUserId(req),
branch: getUserBranch(req),
status: "Open",
    }).sort({ openedAt: -1 });

    res.json({ success: true, data: drawer });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Could not load open POS drawer",
      error: error.message,
    });
  }
};

const openDrawer = async (req, res) => {
  try {
    const userId = getUserId(req);

    const existingOpenDrawer = await POSCashDrawer.findOne({
      openedByUserId: userId,
branch: getUserBranch(req),
status: "Open",
    });

    if (existingOpenDrawer) {
      return res.status(400).json({
        success: false,
        message: "You already have an open cash drawer.",
      });
    }

    const openingFloat = roundMoney(req.body.openingFloat);

    const drawer = await POSCashDrawer.create({
      drawerNumber: `DRAWER-${Date.now()}`,
      openedByUserId: userId,
      openedByName: getUserName(req),
      branch: getUserBranch(req),
      openingFloat,
      expectedCash: openingFloat,
      status: "Open",
      openedAt: new Date(),
      notes: req.body.notes || "",
    });

    res.status(201).json({
      success: true,
      message: "POS cash drawer opened successfully",
      data: drawer,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Could not open POS cash drawer",
      error: error.message,
    });
  }
};

const recordDrawerSale = async (req, res) => {
  try {
    const { paymentMethod, amount } = req.body;

    const drawer = await POSCashDrawer.findOne({
      openedByUserId: getUserId(req),
branch: getUserBranch(req),
status: "Open",
    });

    if (!drawer) {
      return res.status(400).json({
        success: false,
        message: "No open POS cash drawer found. Open drawer before taking payment.",
      });
    }

    await updateDrawerTotals({ drawer, paymentMethod, amount });

    res.json({
      success: true,
      message: "POS drawer sale recorded successfully",
      data: drawer,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Could not record POS drawer sale",
      error: error.message,
    });
  }
};

const findInvoiceForPOS = async (req, res) => {
  try {
    const { invoiceNumber } = req.params;

    const shippingInvoice = await Invoice.findOne({ invoiceNumber });

        if (shippingInvoice) {
      const trackingNumbers = (shippingInvoice.packages || [])
        .map((pkg) => pkg.trackingNumber)
        .filter(Boolean);

      const pickupPackages = shippingInvoice.customerEkonId && trackingNumbers.length
        ? await Package.find({
            customerEkonId: shippingInvoice.customerEkonId,
            trackingNumber: { $in: trackingNumbers },
            status: "Ready for Pickup",
          }).select("trackingNumber -_id").lean()
        : [];

      return res.json({
        success: true,
        data: {
          invoiceType: "Shipping",
          invoice: shippingInvoice,
          pickupTrackingNumbers: pickupPackages.map((pkg) => pkg.trackingNumber),
        },
      });
    }

    const marketplaceInvoice = await MarketplaceInvoice.findOne({
      invoiceNumber,
    });

    if (marketplaceInvoice) {
      return res.json({
        success: true,
        data: {
          invoiceType: "Marketplace",
          invoice: marketplaceInvoice,
        },
      });
    }

    res.status(404).json({
      success: false,
      message: "No shipping or marketplace invoice found with that invoice number.",
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Could not find invoice",
      error: error.message,
    });
  }
};

const confirmPaidInvoicePickup = async (req, res) => {
  const { invoiceNumber, handoverTrackingNumbers } = req.body || {};

  const fail = (message, statusCode = 400) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    throw error;
  };

  try {
    if (
      typeof invoiceNumber !== "string" ||
      !invoiceNumber.trim() ||
      !Array.isArray(handoverTrackingNumbers) ||
      handoverTrackingNumbers.length === 0 ||
      handoverTrackingNumbers.some(
        (number) =>
          typeof number !== "string" ||
          !number ||
          number !== number.trim()
      ) ||
      new Set(handoverTrackingNumbers).size !== handoverTrackingNumbers.length
    ) {
      fail("Enter an invoice number and select distinct packages for pickup.");
    }

    const data = await mongoose.connection.transaction(async (session) => {
      const invoice = await Invoice.findOne({
        invoiceNumber: invoiceNumber.trim(),
      }).session(session);

      if (!invoice) {
        fail("Shipping invoice not found.", 404);
      }

      if (
        invoice.status !== "Paid" ||
        (invoice.balanceDue != null && Number(invoice.balanceDue) !== 0)
      ) {
        fail("Confirm Pickup is only available for fully paid shipping invoices.", 409);
      }

      const invoiceTrackingNumbers = new Set(
        (invoice.packages || []).map((pkg) => pkg.trackingNumber)
      );

      if (
        !invoice.customerEkonId ||
        handoverTrackingNumbers.some(
          (number) => !invoiceTrackingNumbers.has(number)
        )
      ) {
        fail("Every selected package must belong to this invoice.", 409);
      }

      const packages = await Package.find({
        customerEkonId: invoice.customerEkonId,
        trackingNumber: { $in: handoverTrackingNumbers },
      }).session(session);

      if (
        packages.length !== handoverTrackingNumbers.length ||
        packages.some(
          (pkg) => !["Ready for Pickup", "Delivered"].includes(pkg.status)
        )
      ) {
        fail("A selected package is unavailable for pickup. Reload the invoice and check the package statuses.", 409);
      }

      const deliveredTrackingNumbers = [];
      const alreadyDeliveredTrackingNumbers = [];

      for (const pkg of packages) {
        if (pkg.status === "Delivered") {
          alreadyDeliveredTrackingNumbers.push(pkg.trackingNumber);
          continue;
        }

        applyPackageStatusDetails(pkg, "Delivered", req.user, {
  source: "POS paid-invoice pickup",
  reason: `Pickup confirmed for invoice ${invoice.invoiceNumber}`,
});
        await pkg.save({ session });

        await syncCustomerPurchaseFromPackage({
          pkg,
          user: req.user,
          session,
        });

        deliveredTrackingNumbers.push(pkg.trackingNumber);
      }

      return {
        invoiceNumber: invoice.invoiceNumber,
        deliveredTrackingNumbers,
        alreadyDeliveredTrackingNumbers,
      };
    });

    return res.json({
      success: true,
      message: data.deliveredTrackingNumbers.length
        ? "Package pickup recorded."
        : "The selected packages were already marked Delivered.",
      data,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Could not confirm pickup. Reload the invoice and check package statuses before retrying.",
    });
  }
};

const cashOutInvoice = async (req, res) => {
  const fail = (message, statusCode = 400) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    throw error;
  };

  try {
        const data = await runPaymentOnce({
      req,
      channel: "POS",
      execute: async (session, paymentRequestFields) => {
        const {
          invoiceType,
          invoiceNumber,
          paymentMethod,
          amountTendered,
          paidIntoAccountNumber,
          paidIntoAccountName,
          notes,
          handoverTrackingNumbers = [],
        } = req.body;

                if (
          !Array.isArray(handoverTrackingNumbers) ||
          handoverTrackingNumbers.some(
            (number) =>
              typeof number !== "string" ||
              !number ||
              number !== number.trim()
          ) ||
          new Set(handoverTrackingNumbers).size !== handoverTrackingNumbers.length
        ) {
          fail("Select valid, distinct tracking numbers for handover.");
        }

        if (handoverTrackingNumbers.length && invoiceType !== "Shipping") {
          fail("Package handover is only available for shipping invoices.");
        }

        if (
          !["Shipping", "Marketplace"].includes(invoiceType) ||
          !invoiceNumber
        ) {
          fail(
            "A Shipping or Marketplace invoice type and invoice number are required."
          );
        }

        if (!paidIntoAccountNumber) {
          fail(
            "Please select the financial account that received this payment."
          );
        }

        const receivingAccount =
          await FinancialAccount.findOne({
            accountNumber: paidIntoAccountNumber,
            status: "Active",
          }).session(session);

        if (!receivingAccount) {
          fail(
            "Selected financial account was not found or is inactive.",
            404
          );
        }

        if (invoiceType === "Marketplace" && (receivingAccount.currency !== "JMD" ||
            !["Cash","Bank"].includes(receivingAccount.accountType) ||
            !["Cash","Bank Transfer","Card"].includes(paymentMethod) ||
            (paymentMethod === "Cash") !== (receivingAccount.accountType === "Cash"))) {
          fail("Match the payment method to a JMD cash or bank account.");
        }
        if (!receivingAccount.linkedChartAccountCode) {
          fail(
            "Selected financial account is not linked to the Chart of Accounts."
          );
        }

        const cashOrBankAccount =
          await ChartOfAccount.findOne({
            accountCode:
              receivingAccount.linkedChartAccountCode,
            status: "Active",
          }).session(session);

        if (!cashOrBankAccount) {
          fail(
            "Linked Chart of Accounts account was not found.",
            404
          );
        }

        const drawer = await POSCashDrawer.findOne({
          openedByUserId: getUserId(req),
          branch: getUserBranch(req),
          status: "Open",
        }).session(session);

        if (!drawer) {
          fail(
            "Open a POS cash drawer before cashing out an invoice."
          );
        }

        const Model =
          invoiceType === "Marketplace"
            ? MarketplaceInvoice
            : Invoice;

        const invoice = await Model.findOne({
          invoiceNumber,
        }).session(session);

        if (!invoice) {
          fail(`${invoiceType} invoice not found.`, 404);
        }

        if (
          [
            "Paid",
            "Cancelled",
            "Refunded",
            "Written Off",
            "Reversed",
          ].includes(invoice.status)
        ) {
          fail(
            `A ${invoice.status} invoice cannot receive a POS payment.`
          );
        }

        const hasEntityCode = Boolean(
          String(invoice.entityCode || "").trim() ||
            String(
              invoice.entitySnapshot?.entityCode || ""
            ).trim()
        );

        let entityContext = {};

        if (
          invoice.invoiceSource === "Storage" ||
          hasEntityCode
        ) {
          entityContext =
            await resolveEntityPostingContext({
              source: invoice,
              sourceName:
                `Invoice ${invoice.invoiceNumber}`,
            });
        }

        const finalTotal = roundMoney(
          invoice.finalTotal || 0
        );

        const existingPaid = roundMoney(
          invoice.amountPaid || 0
        );

        if (
          !Number.isFinite(finalTotal) ||
          !Number.isFinite(existingPaid) ||
          existingPaid < 0
        ) {
          fail(
            "The invoice has invalid payment amounts.",
            409
          );
        }

                const outstandingBeforePayment =
          invoiceType === "Shipping"
            ? assertCollectibleBalance(invoice)
            : roundMoney(finalTotal - existingPaid);

        if (outstandingBeforePayment <= 0) {
          fail("This invoice has no outstanding balance.");
        }

        const tendered = roundMoney(
          amountTendered === undefined ||
          amountTendered === null ||
          amountTendered === ""
            ? outstandingBeforePayment
            : amountTendered
        );

        if (
          !Number.isFinite(tendered) ||
          tendered <= 0
        ) {
          fail("Amount tendered must be greater than zero.");
        }

        const paymentApplied = roundMoney(
          Math.min(tendered, outstandingBeforePayment)
        );

        const changeGiven =
          paymentMethod === "Cash"
            ? roundMoney(
                Math.max(tendered - paymentApplied, 0)
              )
            : 0;

        const newAmountPaid = roundMoney(
          existingPaid + paymentApplied
        );

                const newBalanceDue = roundMoney(
          outstandingBeforePayment - paymentApplied
        );

        invoice.amountPaid = newAmountPaid;
        invoice.balanceDue = newBalanceDue;
        invoice.status =
          newBalanceDue <= 0 ? "Paid" : "Partially Paid";

        if (invoice.status === "Paid") {
          invoice.paidAt = new Date();
        }

        if (invoiceType === "Shipping") {
          invoice.paidDate =
            invoice.status === "Paid"
              ? getDateString()
              : null;

          invoice.paymentMethod = paymentMethod;
          invoice.amountTendered = tendered;
          invoice.changeGiven = changeGiven;
          invoice.paidIntoAccountNumber =
            paidIntoAccountNumber || "";
          invoice.paidIntoAccountName =
            paidIntoAccountName ||
            receivingAccount.accountName;
          invoice.cashierName = getUserName(req);
        }

                const packageAllocations = [];

if (handoverTrackingNumbers.length) {
  const lines = invoice.packages || [];
  const selected = new Set(handoverTrackingNumbers);
  const selectedLines = lines.filter((line) => selected.has(line.trackingNumber));
  const ordinaryFreight =
    (invoice.invoiceSource || "Packages") === "Packages" &&
    !invoice.customerPurchases?.length;

  if (invoice.status !== "Paid") {
    if (!ordinaryFreight) {
      fail("This invoice type requires full payment before package handover.");
    }

    const trackingNumbers = lines.map((line) => line.trackingNumber);
    if (
      !invoice.customerEkonId ||
      trackingNumbers.some((number) => !number) ||
      new Set(trackingNumbers).size !== lines.length ||
      selectedLines.length !== selected.size ||
      lines.some((line) => !Number.isFinite(line.rate) || line.rate < 0)
    ) {
      fail("Check the invoice package tracking numbers and freight rates before partial pickup.");
    }

    const alreadyDelivered = new Set(
      await Package.distinct("trackingNumber", {
        customerEkonId: invoice.customerEkonId,
        trackingNumber: { $in: trackingNumbers },
        status: "Delivered",
      }).session(session)
    );

    const releasedAfterPayment = new Set([
      ...alreadyDelivered,
      ...selected,
    ]);

    if (releasedAfterPayment.size === trackingNumbers.length) {
      fail(
        `This is the final pickup. Collect the remaining invoice balance of ${moneyLabel(outstandingBeforePayment)}.`
      );
    }

    const freightThroughThisPickup = roundMoney(
      lines.reduce(
        (sum, line) =>
          sum + (releasedAfterPayment.has(line.trackingNumber) ? line.rate : 0),
        0
      )
    );

    const requiredNow = roundMoney(
      Math.min(
        outstandingBeforePayment,
        Math.max(0, freightThroughThisPickup - existingPaid)
      )
    );

    if (paymentApplied < requiredNow) {
      fail(
        `Collect at least ${moneyLabel(requiredNow)} to release the selected package(s).`
      );
    }
  }

  if (ordinaryFreight) {
    // Record only the part of this payment applied to selected freight.
    // Earlier deposits and shared invoice fees remain invoice-level amounts.
    const selectedFreight = selectedLines.reduce(
      (sum, line) => sum + (Number.isFinite(line.rate) ? Math.max(0, line.rate) : 0),
      0
    );
    let freightFromThisPayment = Math.min(paymentApplied, selectedFreight);

    for (const line of selectedLines) {
      const amount = roundMoney(
        Math.min(freightFromThisPayment, Math.max(0, Number(line.rate) || 0))
      );
      if (amount > 0) {
        packageAllocations.push({ trackingNumber: line.trackingNumber, amount });
        freightFromThisPayment = roundMoney(freightFromThisPayment - amount);
      }
    }
  }
}

        await invoice.save({ session });

        if (
          invoiceType === "Shipping" &&
          invoice.status === "Paid"
        ) {
          const trackingNumbers = (invoice.packages || [])
            .map((pkg) => pkg.trackingNumber)
            .filter(Boolean);

          if (trackingNumbers.length > 0) {
            await Package.updateMany(
              {
                customerEkonId: invoice.customerEkonId,
                trackingNumber: {
                  $in: trackingNumbers,
                },
              },
              {
                $set: { invoiceStatus: "Paid" },
              },
              { session }
            );
          }
        }

                const deliveredTrackingNumbers = [];

        if (handoverTrackingNumbers.length) {
          const invoiceTrackingNumbers = new Set(
            (invoice.packages || []).map((pkg) => pkg.trackingNumber)
          );

          if (
            !invoice.customerEkonId ||
            handoverTrackingNumbers.some(
              (number) => !invoiceTrackingNumbers.has(number)
            )
          ) {
            fail("Every handover package must belong to this invoice.", 409);
          }

          const packagesToDeliver = await Package.find({
            customerEkonId: invoice.customerEkonId,
            trackingNumber: { $in: handoverTrackingNumbers },
            status: "Ready for Pickup",
          }).session(session);

          if (packagesToDeliver.length !== handoverTrackingNumbers.length) {
            fail(
              "One or more selected packages are no longer ready for pickup. Refresh the invoice before trying again.",
              409
            );
          }

          for (const pkg of packagesToDeliver) {
            applyPackageStatusDetails(pkg, "Delivered", req.user, {
  source: "POS checkout",
  reason: `Handover confirmed for invoice ${invoice.invoiceNumber}`,
});
            await pkg.save({ session });

            await syncCustomerPurchaseFromPackage({
              pkg,
              user: req.user,
              session,
            });

            deliveredTrackingNumbers.push(pkg.trackingNumber);
          }
        }

        await updateDrawerTotals({
          drawer,
          paymentMethod,
          amount: paymentApplied,
          session,
        });

        const postingDate = getDateString();
        const journalEntry = await postJournalEntry({
          session,
          entryDate: postingDate,
          reference:
            `${invoiceType} invoice ${invoiceNumber}`,
          sourceModule: "POS",
          ...entityContext,
          memo:
            `POS payment received for ${invoiceType} invoice ${invoiceNumber}`,
          createdBy: getUserName(req),
          lines: [
            {
              accountCode: cashOrBankAccount.accountCode,
              accountName: cashOrBankAccount.accountName,
              debit: paymentApplied,
              credit: 0,
              description:
                `Payment received into ${receivingAccount.accountName}`,
            },
            {
              accountCode:
                SYSTEM_ACCOUNTS.ACCOUNTS_RECEIVABLE,
              debit: 0,
              credit: paymentApplied,
              description:
                `Customer receivable cleared for ${invoiceNumber}`,
            },
          ],
        });

        if (invoiceType === "Marketplace") {
          await require("./marketplaceOrderController").postInvoiceSale(
            invoice, req, session, postingDate, journalEntry, paymentMethod, existingPaid);
        }
        if (invoiceType === "Shipping") {
          invoice.paymentHistory = invoice.paymentHistory || [];

          invoice.paymentHistory.push({
            paymentDate: new Date(),
            amount: paymentApplied,
              packageAllocations,
            paymentMethod,
            receivingAccountNumber: receivingAccount.accountNumber,
            receivingAccountName: receivingAccount.accountName,
            journalEntryNumber: journalEntry.entryNumber,
            receivedBy: getUserName(req),
          });

          await invoice.save({ session });

          if (invoice.customerPurchases?.length) {
            await allocateInvoicePaymentToPurchases({
              session,
              invoice,
              paymentAmount: paymentApplied,
              paymentJournalEntryNumber: journalEntry.entryNumber,
              paymentDate: new Date(),
              receivedBy: getUserName(req),
            });
          }
        }

        const [financeTransaction] =
          await AccountTransaction.create(
            [
              {
                                transactionNumber:
                  `TRN-POS-${crypto.randomUUID()}`,
                ...paymentRequestFields,
                accountNumber:
                  receivingAccount.accountNumber,
                accountName:
                  receivingAccount.accountName,
                linkedChartAccountCode:
                  cashOrBankAccount.accountCode,
                journalEntryNumber:
                  journalEntry.entryNumber,
                ledgerReference:
                  journalEntry.entryNumber,
                                transactionType: "Invoice Payment",
                invoiceNumber,
                customerName: invoice.customerName || "",
                customerEkonId:
                  invoice.customerEkonId ||
                  invoice.customerKey ||
                  "",
                branch: getUserBranch(req),
                cashierUserId: String(getUserId(req)),
                cashierName: getUserName(req),
                amount: paymentApplied,
                paymentMethod,
                amountTendered: tendered,
                changeGiven,
                reference:
                  `${invoiceType} invoice ${invoiceNumber}`,
                notes:
                  notes ||
                  `POS cashout by ${getUserName(req)} at ${getUserBranch(req)} using ${paymentMethod}`,
                transactionDate: new Date(),
              },
            ],
            { session }
          );

        const [transaction] = await POSTransaction.create(
          [
            {
              transactionNumber:
                `POS-${crypto.randomUUID()}`,
                            invoiceType,
              invoiceNumber,
              accountTransactionNumber:
                financeTransaction.transactionNumber,
              journalEntryNumber: journalEntry.entryNumber,
              customerName: invoice.customerName || "",
              customerEkonId:
                invoice.customerEkonId ||
                invoice.customerKey ||
                "",
              amountPaid: paymentApplied,
              amountTendered: tendered,
              changeGiven,
              paymentMethod,
              paidIntoAccountNumber:
                paidIntoAccountNumber || "",
              paidIntoAccountName:
                paidIntoAccountName ||
                receivingAccount.accountName,
              cashierUserId: getUserId(req),
              cashierName: getUserName(req),
              branch: getUserBranch(req),
              drawerNumber: drawer.drawerNumber,
              notes: notes || "",
            },
          ],
          { session }
        );

        const refreshedReceivingAccount =
          await FinancialAccount.findById(
            receivingAccount._id
          ).session(session);

        return {
          invoice,
          deliveredTrackingNumbers,
          drawer,
          transaction,
          financeTransaction,
          receivingAccount:
            refreshedReceivingAccount || receivingAccount,
          journalEntry,
          paymentSummary: {
            invoiceTotal: finalTotal,
            previousPaid: existingPaid,
            paymentApplied,
            amountTendered: tendered,
            changeGiven,
            amountPaid: newAmountPaid,
            balanceDue: newBalanceDue,
            status: invoice.status,
          },
        };
            },
    });

    return res.json({
      success: true,
            paymentRequestReplayed:
        Boolean(data.paymentRequestReplayed),
      message:
        data.invoice.status === "Paid"
          ? `${req.body.invoiceType} invoice paid successfully.`
          : `${req.body.invoiceType} invoice partially paid. Balance remaining: ${data.paymentSummary.balanceDue}`,
      data,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Could not confirm POS payment completion. Check the invoice and POS transactions before retrying.",
      error: error.message,
    });
  }
};

// EKOS shipping discount v2. Only posted package revenue can fund a discount.
async function applyPackageDiscount(req, invoiceNumber, discountAmount, reason) {
  const Journal = require("../models/JournalEntry");
  const cents = n => {
    const v = Number(n ?? 0) * 100;
    if (!Number.isSafeInteger(Math.round(v)) || Math.abs(v - Math.round(v)) > 0.00001)
      throw Error("Use a valid amount with at most two decimal places.");
    return Math.round(v);
  };
  const target = cents(req.body.discountAmount);
  if (target <= 0 || target !== cents(discountAmount)) throw Error("Invalid discount.");
  return mongoose.connection.transaction(async session => {
    const invoice = await Invoice.findOne({invoiceNumber}).session(session);
    if (!invoice || invoice.invoiceSource !== "Packages" || invoice.status !== "Unpaid" ||
        cents(invoice.amountPaid) || cents(invoice.writeOffAmount) || cents(invoice.customerPurchaseRecoveryAmount) ||
        !invoice.journalEntryNumber)
      throw Error("A posted, unpaid package invoice without purchase recovery or write-offs is required.");
    const current = cents(invoice.finalTotal);
    if (cents(assertCollectibleBalance(invoice)) !== current) throw Error("Review the invoice balance.");
    const previous = cents(invoice.posDiscountAmount);
    const base = current + previous;
    if (target >= base || previous < 0) throw Error("Discount must leave a positive balance.");
    if (req.body.expectedTotal != null && (cents(req.body.expectedTotal) !== current ||
        cents(req.body.expectedDiscount) !== previous)) throw Error("Invoice changed. Reload before discounting.");
    const delta = target - previous;
    if (!delta) throw Error("This discount is already applied.");
    const original = await Journal.findOne({entryNumber:invoice.journalEntryNumber}).session(session);
    const changes = await Journal.find({reference:invoiceNumber,
      sourceModule:{$in:["Invoice Points","Invoice Charges","POS Discount"]}}).session(session);
    if (!original || original.reference !== invoiceNumber ||
        (invoice.entityCode && invoice.entityCode !== original.entityCode) ||
        [original,...changes].some(j=>j.status!=="Posted" || j.reversedAt || j.reversalEntryNumber ||
          (j.entityCode||"") !== (original.entityCode||"")))
      throw Error("Check the original sale, entity and adjustments first.");
    const ar = SYSTEM_ACCOUNTS.ACCOUNTS_RECEIVABLE;
    const codes = [SYSTEM_ACCOUNTS.SHIPPING_REVENUE,SYSTEM_ACCOUNTS.DELIVERY_REVENUE];
    const available = new Map(codes.map(k=>[k,0]));
    const applied = new Map(codes.map(k=>[k,0]));
    let outstanding = 0;
    for (const journal of [original,...changes]) {
      const isDiscount = journal.sourceModule==="Invoice Charges" && String(journal.memo).startsWith("POS discount | ");
      for (const line of journal.lines) {
        const value = cents(line.credit)-cents(line.debit);
        const code = line.accountCode;
        if (code===ar) outstanding-=value;
        if (available.has(code)) {
          available.set(code,available.get(code)+value);
          if (isDiscount) applied.set(code,applied.get(code)-value);
        }
      }
    }
    if (outstanding!==current || [...applied.values()].reduce((a,b)=>a+b,0)!==previous)
      throw Error("Invoice differs from the ledger. Review historic discounts before replacing one.");
    const lines = [];
    let left = Math.abs(delta);
    const description = "POS discount on "+invoiceNumber+" / "+reason;
    for (const code of delta>0 ? codes : [...codes].reverse()) {
      const take = Math.min(left,Math.max(0,(delta>0 ? available : applied).get(code)));
      if (!take) continue;
      lines.push({accountCode:code,debit:delta>0?take/100:0,credit:delta<0?take/100:0,description});
      left-=take;
    }
    if (left) throw Error("Discount exceeds eligible shipping and delivery revenue.");
    lines.push({accountCode:ar,debit:delta<0?-delta/100:0,credit:delta>0?delta/100:0,description});
    const at = new Date();
    const journal = await postJournalEntry({session,entryDate:new Date(at.getTime()-18000000).toISOString().slice(0,10),
      reference:invoiceNumber,sourceModule:"Invoice Charges",
      memo:"POS discount | "+invoiceNumber+" | JMD "+previous/100+" to "+target/100,
      entityId:original.entityId||null,entityCode:original.entityCode||"",entitySnapshot:original.entitySnapshot||null,
      createdBy:getUserName(req),lines});
    if (!journal?.entryNumber) throw Error("No discount journal returned.");
    const discountedTotal=(base-target)/100;
    Object.assign(invoice,{prePosDiscountTotal:base/100,posDiscountAmount:discountAmount,posDiscountReason:reason,
      posDiscountApprovedBy:getUserName(req),posDiscountApprovedByUserId:String(getUserId(req)),
      posDiscountAppliedAt:at,finalTotal:discountedTotal,balanceDue:discountedTotal});
    await invoice.save({session});
    if(req.body.kind==="Discount"&&reason.startsWith("[Manager override] "))await POSActionLog.create([{actionType:"Manager Override",invoiceNumber,invoiceType:"Shipping",
      reason:reason+" / "+journal.entryNumber,amount:discountAmount,branch:getUserBranch(req),cashierUserId:getUserId(req),cashierName:getUserName(req),approvedByUserId:getUserId(req),approvedByName:getUserName(req)}],{session});
    await POSActionLog.create([{actionType:"Discount Authorization",invoiceNumber,invoiceType:"Shipping",
      reason:reason+" / "+journal.entryNumber,amount:discountAmount,branch:getUserBranch(req),
      cashierUserId:getUserId(req),cashierName:getUserName(req),approvedByUserId:getUserId(req),
      approvedByName:getUserName(req)}],{session});
    return {invoiceType:"Shipping",invoice,preDiscountTotal:base/100,discountAmount,discountedTotal,journalEntryNumber:journal.entryNumber};
  });
}

const applyPOSDiscount = async (
  req,
  res
) => {
  try {
    const invoiceType =
      String(
        req.body.invoiceType || ""
      ).trim();

    const invoiceNumber =
      String(
        req.body.invoiceNumber || ""
      ).trim();

    const discountAmount =
      roundMoney(
        req.body.discountAmount
      );

    const reason =
      String(
        req.body.reason || ""
      ).trim();

    if (
      ![
        "Shipping",
        "Marketplace",
      ].includes(invoiceType)
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Invoice type must be Shipping or Marketplace.",
      });
    }

    if (!invoiceNumber) {
      return res.status(400).json({
        success: false,
        message:
          "Load an invoice before applying a discount.",
      });
    }

    if (discountAmount <= 0) {
      return res.status(400).json({
        success: false,
        message:
          "Discount amount must be greater than zero.",
      });
    }

    if (reason.length < 3) {
      return res.status(400).json({
        success: false,
        message:
          "A discount reason is required.",
      });
    }

    if (invoiceType === "Shipping") {
      const data = await applyPackageDiscount(req,invoiceNumber,discountAmount,reason);
      return res.json({success:true,message:"Discount posted. Journal "+data.journalEntryNumber,data});
    }

    const Model =
      invoiceType === "Marketplace"
        ? MarketplaceInvoice
        : Invoice;

    const invoice =
      await Model.findOne({
        invoiceNumber,
      });

    if (!invoice) {
      return res.status(404).json({
        success: false,
        message:
          `${invoiceType} invoice was not found.`,
      });
    }

        if (invoice.invoiceSource === "Storage") {
      return res.status(409).json({
        success: false,
        message:
          "Storage invoices cannot receive general POS discounts.",
      });
    }

    if (
      invoice.status === "Paid" ||
      invoice.status === "Cancelled"
    ) {
      return res.status(409).json({
        success: false,
        message:
          `A ${invoice.status.toLowerCase()} invoice cannot be discounted.`,
      });
    }

    if (
      Number(invoice.amountPaid || 0) >
        0 ||
      invoice.status ===
        "Partially Paid"
    ) {
      return res.status(409).json({
        success: false,
        message:
          "A discount cannot be applied after payment has started.",
      });
    }

    const existingPosDiscount =
      roundMoney(
        invoice.posDiscountAmount
      );

    const currentTotal =
      roundMoney(
        invoice.finalTotal
      );

    const preDiscountTotal =
      roundMoney(
        Number(
          invoice.prePosDiscountTotal ||
            0
        ) > 0
          ? invoice.prePosDiscountTotal
          : currentTotal +
              existingPosDiscount
      );

    if (
      discountAmount >=
      preDiscountTotal
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Discount must be less than the invoice total.",
      });
    }

    const discountedTotal =
      roundMoney(
        preDiscountTotal -
          discountAmount
      );

    invoice.prePosDiscountTotal =
      preDiscountTotal;

    invoice.posDiscountAmount =
      discountAmount;

    invoice.posDiscountReason =
      reason;

    invoice.posDiscountApprovedBy =
      getUserName(req);

    invoice.posDiscountApprovedByUserId =
      String(getUserId(req));

    invoice.posDiscountAppliedAt =
      new Date();

    invoice.finalTotal =
      discountedTotal;

    invoice.balanceDue =
      discountedTotal;

    await invoice.save();

    await POSActionLog.create({
      actionType:
        "Discount Authorization",

      invoiceNumber:
        invoice.invoiceNumber,

      invoiceType,

      reason,

      amount: discountAmount,

      branch:
        getUserBranch(req),

      cashierUserId:
        getUserId(req),

      cashierName:
        getUserName(req),

      approvedByUserId:
        getUserId(req),

      approvedByName:
        getUserName(req),
    });

    return res.json({
      success: true,

      message:
        `${moneyLabel(
          discountAmount
        )} discount applied successfully.`,

      data: {
        invoiceType,
        invoice,
        preDiscountTotal,
        discountAmount,
        discountedTotal,
      },
    });
  } catch (error) {
    console.error(
      "Apply POS discount error:",
      error
    );

    return res.status(400).json({
      success: false,
      message:
        error.message ||
        "The POS discount could not be applied.",
    });
  }
};

const closeDrawer = async (req, res) => {
  try {
    const closingCashCount = roundMoney(req.body.closingCashCount);

    const drawer = await POSCashDrawer.findOne({
      openedByUserId: getUserId(req),
branch: getUserBranch(req),
status: "Open",
    });

    if (!drawer) {
      return res.status(400).json({
        success: false,
        message: "No open POS cash drawer found.",
      });
    }

    drawer.closingCashCount = closingCashCount;
    drawer.cashVariance = roundMoney(
      closingCashCount - Number(drawer.expectedCash || 0)
    );
    drawer.status = "Closed";
    drawer.closedAt = new Date();
    drawer.notes = req.body.notes || drawer.notes;

    await drawer.save();

    res.json({
      success: true,
      message: "POS cash drawer closed successfully",
      data: drawer,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Could not close POS cash drawer",
      error: error.message,
    });
  }
};

const getDrawerHistory = async (req, res) => {
  try {
    const drawers = await POSCashDrawer.find({
      branch: getUserBranch(req),
    })
      .sort({ openedAt: -1 })
      .limit(100);

    res.json({ success: true, data: drawers });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Could not load POS drawer history",
      error: error.message,
    });
  }
};

const getPOSTransactions = async (req, res) => {
  try {
    const transactions = await POSTransaction.find({
      branch: getUserBranch(req),
    })
      .sort({ createdAt: -1 })
      .limit(100);

    res.json({ success: true, data: transactions });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Could not load POS transactions",
      error: error.message,
    });
  }
};

const getPOSAnalytics = async (req, res) => {
  try {
    const branch = getUserBranch(req);

    const transactions = await POSTransaction.find({ branch });
    const drawers = await POSCashDrawer.find({ branch });

    const totals = transactions.reduce(
      (summary, item) => {
        summary.totalSales += Number(item.amountPaid || 0);
        summary.transactionCount += 1;
        summary.byMethod[item.paymentMethod] =
          (summary.byMethod[item.paymentMethod] || 0) +
          Number(item.amountPaid || 0);
        summary.byCashier[item.cashierName] =
          (summary.byCashier[item.cashierName] || 0) +
          Number(item.amountPaid || 0);
        return summary;
      },
      {
        branch,
        totalSales: 0,
        transactionCount: 0,
        drawerCount: drawers.length,
        byMethod: {},
        byCashier: {},
      }
    );

    res.json({ success: true, data: totals });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Could not load POS analytics",
      error: error.message,
    });
  }
};

const createShiftHandover = async (req, res) => {
  try {
    const drawer = await POSCashDrawer.findOne({
      openedByUserId: getUserId(req),
      branch: getUserBranch(req),
      status: "Open",
    });

    if (!drawer) {
      return res.status(400).json({
        success: false,
        message: "No open drawer found for shift handover.",
      });
    }

    const countedCash = roundMoney(req.body.countedCash);

    const handover = await POSShiftHandover.create({
      drawerNumber: drawer.drawerNumber,
      branch: drawer.branch,
      fromCashierUserId: getUserId(req),
      fromCashierName: getUserName(req),
      toCashierName: req.body.toCashierName || "",
      expectedCash: drawer.expectedCash,
      countedCash,
      variance: roundMoney(countedCash - Number(drawer.expectedCash || 0)),
      notes: req.body.notes || "",
    });

    res.status(201).json({
      success: true,
      message: "Shift handover recorded successfully",
      data: handover,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Could not record shift handover",
      error: error.message,
    });
  }
};

const createPOSActionLog = async (req, res) => {
  try {
    const log = await POSActionLog.create({
      actionType: req.body.actionType,
      invoiceNumber: req.body.invoiceNumber || "",
      invoiceType: req.body.invoiceType || "",
      reason: req.body.reason || "",
      amount: roundMoney(req.body.amount),
      branch: getUserBranch(req),
      cashierUserId: getUserId(req),
      cashierName: getUserName(req),
      approvedByUserId: getUserId(req),
      approvedByName: getUserName(req),
    });

    res.status(201).json({
      success: true,
      message: `${req.body.actionType} logged successfully`,
      data: log,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Could not log POS action",
      error: error.message,
    });
  }
};

const getReceiptData = async (req, res) => {
  try {
    const transaction = await POSTransaction.findOne({
      transactionNumber: req.params.transactionNumber,
      branch: getUserBranch(req),
    });

    if (!transaction) {
      return res.status(404).json({
        success: false,
        message: "Receipt transaction not found.",
      });
    }

    res.json({
      success: true,
      data: {
        businessName: "Eltham Konnect",
        branch: transaction.branch,
        transaction,
        printedAt: new Date(),
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Could not load receipt data",
      error: error.message,
    });
  }
};

// Loaded by posController after the existing requires.
const managerMoney = value => {
  const v=Number(value??0)*100;
  if(!Number.isSafeInteger(Math.round(v))||Math.abs(v-Math.round(v))>0.00001)throw Error("Invalid JMD amount.");
  return Math.round(v);
};
const checkPOS=(ok,message)=>{if(!ok)throw Error(message);};
async function postManagerAction(req,res){
  try {
    const b=req.body||{}, kind=b.kind, C=managerMoney, check=checkPOS;
    const number=String(b.invoiceNumber||"").trim(), reason=String(b.reason||"").trim();
    const branch=getUserBranch(req), name=getUserName(req), uid=String(getUserId(req));
    check(req.user?.role==="Admin"||req.user?.permissions?.includes("pos_manager_override"),"Manager permission required.");
    check(uid&&branch&&number&&reason.length>=5&&reason.length<=240,"Select an invoice and provide a reason of 5 to 240 characters.");
    check(["Discount","Price","Void invoice","Void payment","Refund"].includes(kind),"Unknown manager action.");
    check(b.expectedTotal!=null&&b.expectedPaid!=null&&b.expectedDiscount!=null,"Refresh the invoice.");
    const amt=C(b.amount);
    if(kind==="Discount"){
      check(amt>0&&C(b.expectedPaid)===0,"Enter the new discount amount.");
      const result=await applyPackageDiscount({...req,body:{...b,discountAmount:amt/100}},number,amt/100,"[Manager override] "+reason);
      return res.json({success:true,data:result,message:"Discount authorized and applied."});
    }
    const Journal=require("../models/JournalEntry");
    const output=await mongoose.connection.transaction(async session=>{
      const inv=await Invoice.findOne({invoiceNumber:number}).session(session);
      check(inv?.invoiceSource==="Packages"&&inv.journalEntryNumber&&!inv.customerPurchases?.length&&!C(inv.customerPurchaseRecoveryAmount)&&!C(inv.writeOffAmount),"Only posted package invoices without purchase allocations or write-offs are eligible.");
      const paid=C(inv.amountPaid),total=C(inv.finalTotal),due=C(inv.balanceDue);
      check(total>0&&paid>=0&&due>=0&&paid+due===total&&total===C(b.expectedTotal)&&paid===C(b.expectedPaid)&&C(b.expectedDiscount)===C(inv.posDiscountAmount),"Invoice changed or inconsistent. Reload before continuing.");
      const tracks=inv.packages.map(p=>p.trackingNumber);
      check(tracks.length&&tracks.every(Boolean)&&new Set(tracks).size===tracks.length,"Check package tracking numbers.");
      const query={customerEkonId:inv.customerEkonId,trackingNumber:{$in:tracks}};
      const packages=await Package.find(query).session(session);
      check(packages.length===tracks.length&&new Set(packages.map(p=>p.trackingNumber)).size===tracks.length,"Package records differ from invoice.");
      if(kind!=="Refund")check(packages.every(p=>p.status==="Ready for Pickup"),"Only undelivered packages ready for pickup can be voided or repriced.");
      const orig=await Journal.findOne({entryNumber:inv.journalEntryNumber}).session(session);
      const entries=await Journal.find({reference:number,sourceModule:{$in:["Invoice Charges","Invoice Points","POS Discount"]}}).session(session);
      const valid=j=>j?.status==="Posted"&&!j.reversedAt&&!j.reversalEntryNumber;
      check(orig&&orig.reference===number&&orig.sourceModule==="Invoices"&&(!inv.entityCode||inv.entityCode===orig.entityCode)&&[orig,...entries].every(j=>valid(j)&&(j.entityCode||"")===(orig.entityCode||"")),"Review the original sale and adjustments.");
      const ar=SYSTEM_ACCOUNTS.ACCOUNTS_RECEIVABLE,ship=SYSTEM_ACCOUNTS.SHIPPING_REVENUE;
      const sums=new Map();
      for(const j of [orig,...entries])for(const l of j.lines)sums.set(l.accountCode,(sums.get(l.accountCode)||0)+C(l.debit)-C(l.credit));
      check(sums.get(ar)===total&&sums.get(ship)===-total&&[...sums].every(([k,v])=>!v||k===ar||k===ship),"This invoice has a mixed posting layout. Review it in Finance.");
      const date=getDateString(), ids=[];
      async function post(debit,credit,value,memo,source="Invoice Charges",reference=number,entity=orig){
        check(value>0&&debit!==credit,"Invalid adjustment.");
        const j=await postJournalEntry({session,entryDate:date,reference,sourceModule:source,
          entityCode:entity.entityCode||"",entityId:entity.entityId||null,entitySnapshot:entity.entitySnapshot||null,
          memo:memo+" | "+number+" | "+reason,createdBy:name,lines:[
            {accountCode:debit,debit:value/100,credit:0,description:memo},
            {accountCode:credit,debit:0,credit:value/100,description:memo}
          ]});
        check(j?.entryNumber,"Posting was not confirmed.");ids.push(j.entryNumber);return j.entryNumber;
      }
      const updatePackages=async invoiceStatus=>{
        const r=await Package.updateMany({...query,status:"Ready for Pickup"},{$set:{invoiceStatus}},{session});
        check(r.matchedCount===tracks.length,"Pickup status changed.");
      };
      let logged=amt,reference="",detail="",refund=kind==="Refund";
      if(kind==="Price"||kind==="Void invoice"){
        check(inv.status==="Unpaid"&&!paid&&(inv.paymentHistory||[]).reduce((sum,h)=>sum+C(h.amount),0)===0,"A clean unpaid invoice is required.");
        if(kind==="Price"){
          const line=inv.packages.find(x=>x.trackingNumber===b.trackingNumber);
          check(line&&amt>0&&C(line.rate)===C(b.previousRate)&&C(inv.subtotal)===inv.packages.reduce((v,p)=>v+C(p.rate),0),"Reload and choose a valid package price.");
          const change=amt-C(line.rate);
          check(change&&total+change>0,"Price must change and leave a positive invoice total.");
          detail=line.trackingNumber+" JMD "+line.rate+" to "+amt/100;
          await post(change>0?ar:ship,change>0?ship:ar,Math.abs(change),"Manager price "+detail);
          line.rate=amt/100;inv.subtotal=(C(inv.subtotal)+change)/100;
          inv.finalTotal=inv.balanceDue=(total+change)/100;
          if(inv.posDiscountAmount)inv.prePosDiscountTotal=(total+change+C(inv.posDiscountAmount))/100;
        }else{
          if(inv.pointsRedeemed){
            const Customer=require("../models/Customer"),History=require("../models/PointsHistory");
            const customer=await Customer.findOne({ekonId:inv.customerEkonId}).session(session);
            const events=await History.find({customerEkonId:inv.customerEkonId,reference:number}).session(session);
            const restore=inv.pointsRedeemed;
            check(customer&&Number.isSafeInteger(restore)&&restore>0&&events.length&&events.every(e=>e.points<0&&e.action==="Redeemed on "+number)&&
              events.reduce((a,e)=>a-e.points,0)===restore,"Check the customer's original redemption records before cancellation.");
            check(Number.isSafeInteger(customer.pointsBalance)&&customer.pointsBalance>=0&&customer.pointsBalance+restore<=1500,"Full restoration exceeds 1,500 points or balance is invalid. No cancellation posted.");
            customer.pointsBalance+=restore;
            customer.lastActivityDate=date;
            await customer.save({session});
            await History.create([{customerEkonId:inv.customerEkonId,customerName:inv.customerName,action:"Restored after invoice void",points:restore,reference:number,note:name+" / "+reason,date}],{session});
            detail="Restored "+restore+" points";
          }
          await post(ship,ar,total,"Void unpaid invoice");
          inv.status="Cancelled";inv.balanceDue=0;inv.paymentLink="";logged=total;
          await updatePackages("Pending");
        }
      }else{
        const id=String(b.transactionNumber||"").trim();
        const t=await POSTransaction.findOne({transactionNumber:id,invoiceNumber:number,invoiceType:"Shipping",branch}).session(session);
        check(t&&C(t.amountPaid)>0&&t.journalEntryNumber&&t.accountTransactionNumber,"Choose an original payment from this branch.");
        const finance=await AccountTransaction.findOne({transactionNumber:t.accountTransactionNumber}).session(session);
        const account=await FinancialAccount.findOne({accountNumber:t.paidIntoAccountNumber,status:"Active"}).session(session);
        const payment=await Journal.findOne({entryNumber:t.journalEntryNumber}).session(session);
        const code=account?.linkedChartAccountCode;
        check(finance?.invoiceNumber===number&&finance?.branch===branch,"Original invoice and payment branch do not match.");
        check(account?.currency==="JMD"&&["Bank","Cash"].includes(account.accountType)&&code&&!["1000","1020"].includes(code)&&
          finance?.transactionType==="Invoice Payment"&&finance.accountNumber===account.accountNumber&&finance.journalEntryNumber===t.journalEntryNumber&&
          C(finance.amount)===C(t.amountPaid)&&valid(payment)&&payment.sourceModule==="POS"&&payment.reference==="Shipping invoice "+number&&
          (orig.entityCode||"")===(payment.entityCode||"")&&payment.lines.length===2&&payment.lines.some(l=>l.accountCode===code&&C(l.debit)===C(t.amountPaid))&&
          payment.lines.some(l=>l.accountCode===ar&&C(l.credit)===C(t.amountPaid)),"Unable to verify original payment, account and journal.");
        const history=inv.paymentHistory.filter(h=>h.journalEntryNumber===t.journalEntryNumber);
        check(history.length===1&&C(history[0].amount)===C(t.amountPaid)&&inv.paymentHistory.reduce((v,h)=>v+C(h.amount),0)===paid,"Payment history does not reconcile.");
        const previous=await AccountTransaction.find({reference:id,transactionType:"Adjustment"}).session(session);
        check(!previous.some(r=>r.notes?.startsWith("Void payment")),"Payment already voided.");
        const left=C(t.amountPaid)-previous.reduce((v,r)=>v+C(r.amount),0);
        const value=refund?amt:C(t.amountPaid);
        check(value>0&&value<=left&&value<=paid,"Value exceeds remaining refundable payment.");
        const cash=t.paymentMethod==="Cash";
        const drawer=await POSCashDrawer.findOne(refund?{branch,status:"Open",openedByUserId:uid}:{branch,status:"Open",drawerNumber:t.drawerNumber}).session(session);
        check(drawer,"Open the manager drawer for refunds. Payment voids require the original drawer to still be open.");
        if(refund){
          check(inv.status==="Paid"&&due===0,"Refunds require a fully paid invoice.");
          check(b.payoutConfirmed===true,"Confirm the customer payout.");
          const proof=String(b.payoutReference||"").trim();
          check(/^[a-zA-Z0-9._-]{4,80}$/.test(proof),"Enter a unique refund reference, 4 to 80 letters, digits, periods, underscores or hyphens.");
          check((cash&&account.accountType==="Cash")||(!cash&&account.accountType==="Bank"),"Refund method and receiving account do not agree.");
          check(!cash||C(drawer.expectedCash)>=value,"Insufficient cash in the manager drawer.");
          detail="Refund "+proof;
          reference="POS-REF-"+proof.toUpperCase();
          check(!await POSTransaction.exists({transactionNumber:reference}).session(session),"Payout reference already posted.");
          check(!C(inv.customsDuty)&&!C(inv.gct)&&!C(inv.processingFee)&&!C(inv.otherAdjustment),"Review taxes or mixed charges before refunding.");
          await post(ship,ar,value,"POS refund "+id+" "+proof);
          inv.finalTotal=(total-value)/100;
          inv.status=total===value?"Refunded":"Paid";
        }else{
          check(["Partially Paid","Paid"].includes(inv.status)&&!previous.length&&!history[0].packageAllocations?.length&&!finance.cleared&&!finance.reconciled&&!finance.lockedByReconciliation,"This payment has allocations, refunds or reconciliation. Use Finance review.");
          check(b.mistakeConfirmed===true,"Confirm no funds are retained.");
          reference="POS-VOID-"+id;
          inv.balanceDue=(due+value)/100;
          inv.status=paid===value?"Unpaid":"Partially Paid";
          inv.paidAt=null;inv.paidDate="";inv.paymentLink="";
          await updatePackages("Issued");
        }
        const journal=await post(ar,code,value,kind+" "+id+" "+detail,"POS Manager",id,payment);
        inv.amountPaid=(paid-value)/100;
        inv.paymentHistory.push({paymentDate:new Date(),amount:-value/100,paymentMethod:t.paymentMethod,receivingAccountNumber:account.accountNumber,receivingAccountName:account.accountName,journalEntryNumber:journal,receivedBy:name});
        const notes=kind+" | "+id+" | "+detail+" | "+reason;
        const common={branch,cashierUserId:uid,cashierName:name,paymentMethod:t.paymentMethod,journalEntryNumber:journal,notes};
        const trn="TRN-"+reference;
        await AccountTransaction.create([{...common,invoiceNumber:number,transactionNumber:trn,transactionType:"Adjustment",transactionDirection:"Withdrawal",
          accountNumber:account.accountNumber,accountName:account.accountName,linkedChartAccountCode:code,reference:id,ledgerReference:journal,amount:value/100}],{session});
        await POSTransaction.create([{...common,transactionNumber:reference,accountTransactionNumber:trn,invoiceType:"Shipping",
          invoiceNumber:number,customerName:inv.customerName,customerEkonId:inv.customerEkonId,amountPaid:-value/100,
          paidIntoAccountNumber:account.accountNumber,paidIntoAccountName:account.accountName,drawerNumber:drawer.drawerNumber}],{session});
        await updateDrawerTotals({drawer,paymentMethod:t.paymentMethod,amount:-value/100,session});
        logged=value;
      }
      await inv.save({session});
      await POSActionLog.create([{actionType:kind==="Price"?"Manager Override":refund?"Refund":"Void",invoiceNumber:number,invoiceType:"Shipping",
        reason:[kind,detail,reference,reason,...ids].filter(Boolean).join(" / "),amount:logged/100,branch,cashierUserId:uid,cashierName:name,approvedByUserId:uid,approvedByName:name}],{session});
      return {invoice:inv,journals:ids,transactionNumber:reference};
    });
    return res.json({success:true,message:kind+" posted.",data:output});
  }catch(e){return res.status(409).json({success:false,message:e.code===11000?"Duplicate reference. Check receipts before retrying.":e.message});}
}

module.exports = {
  postManagerAction,
  getOpenDrawer,
  openDrawer,
  recordDrawerSale,
  findInvoiceForPOS,
  cashOutInvoice,
  confirmPaidInvoicePickup,
  applyPOSDiscount,
  closeDrawer,
  getDrawerHistory,
  getPOSTransactions,
  getPOSAnalytics,
createShiftHandover,
createPOSActionLog,
getReceiptData,
};