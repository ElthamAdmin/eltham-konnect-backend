const MarketplaceInvoice = require("../models/MarketplaceInvoice");
const AccountTransaction = require("../models/AccountTransaction");
const conflict = message => { throw Object.assign(new Error(message), {statusCode:409}); };
const MarketplaceOrder = require("../models/MarketplaceOrder");
const MarketplaceCart = require("../models/MarketplaceCart");
const MarketplaceProduct = require("../models/MarketplaceProduct");
const AmazonAssociateItem = require("../models/AmazonAssociateItem");
const FinancialAccount = require("../models/FinancialAccount");
const ChartOfAccount = require("../models/ChartOfAccount");
const {
  isRetiredPostingAccount,
} = require("../services/accountingEngine/validationService");

const {
  postJournalEntry,

  SYSTEM_ACCOUNTS,
} = require("../utils/generalLedgerPoster");

const getCustomerKey = (req) =>
  req.user?.ekonId ||
  req.user?.customerEkonId ||
  req.user?.id ||
  req.user?._id ||
  req.user?.email;

const createOrderNumber = () => `MKT-${Date.now()}`;

const deductInventoryForOrder = async (order, session) => {
  if (order.inventoryDeducted) {
    return order;
  }

  let totalCOGS = 0;

  for (const item of order.items) {
    const product = await MarketplaceProduct.findOne({
      itemNumber: item.itemNumber,
    }).session(session);

    if (!product) {
      throw new Error(`Product not found: ${item.itemNumber}`);
    }

    const quantityOrdered = Number(item.quantity || 0);
    if (!Number.isSafeInteger(quantityOrdered) || quantityOrdered < 1) conflict("Check item quantity.");

    if (Number(product.quantityInStock || 0) < quantityOrdered) {
      throw new Error(
        `Insufficient stock for ${product.title}. Available: ${product.quantityInStock}, Ordered: ${quantityOrdered}`
      );
    }

    product.quantityInStock =
      Number(product.quantityInStock || 0) - quantityOrdered;

    if (product.quantityInStock <= 0) {
      product.status = "Out of Stock";
    }

    await product.save({session});

    totalCOGS += Number(product.costPrice || 0) * quantityOrdered;
  }

  order.inventoryDeducted = true;
  order.inventoryDeductedAt = new Date();
  order.costOfGoodsSold = totalCOGS;
  order.grossProfit = Number(order.subtotal || 0) - totalCOGS;

  return order;
};

const postMarketplaceAccountingForOrder = async (order, req, session, postingDate, saleAmount) => {
  if (order.accountingPosted) {
    return order;
  }


  const cogsAmount = Number(order.costOfGoodsSold || 0);

  if (!Number.isFinite(saleAmount) || saleAmount <= 0) {
    throw new Error("Marketplace sale amount must be greater than zero.");
  }



  const lines = [
    {
      accountCode: SYSTEM_ACCOUNTS.ACCOUNTS_RECEIVABLE,
      debit: saleAmount,
      credit: 0,
      description: `Marketplace sale receivable for ${order.orderNumber}`,
    },
    {
      accountCode: SYSTEM_ACCOUNTS.MARKETPLACE_REVENUE,
      debit: 0,
      credit: saleAmount,
      description: `Marketplace revenue for ${order.orderNumber}`,
    },
  ];

  if (cogsAmount > 0) {
    lines.push(
      {
        accountCode: SYSTEM_ACCOUNTS.COST_OF_SALES,
        debit: cogsAmount,
        credit: 0,
        description: `Marketplace cost of sales for ${order.orderNumber}`,
      },
      {
        accountCode: SYSTEM_ACCOUNTS.INVENTORY,
        debit: 0,
        credit: cogsAmount,
        description: `Inventory reduction for ${order.orderNumber}`,
      }
    );
  }

  const journalEntry = await postJournalEntry({
    session, entryDate: postingDate,
    memo: `Marketplace order accounting posted for ${order.orderNumber}`,
    reference: order.orderNumber,
    sourceModule: "Marketplace",
    createdBy:
      req.user?.fullName || req.user?.name || req.user?.email || "System User",
    lines,
  });

  order.accountingPosted = true;
  order.accountingPostedAt = new Date();
  order.journalEntryNumber = journalEntry?.entryNumber || "";

  return order;
};

const loadMarketplaceReceivingAccounts = async (session = null) => {
  const accounts = await FinancialAccount.find({
    status: "Active",
    accountType: { $in: ["Bank", "Cash"] },
    currency: "JMD",
  })
    .session(session).select("accountNumber accountName accountType linkedChartAccountCode branch")
    .sort({ accountName: 1, accountNumber: 1 })
    .lean();

  const linkedCodes = accounts
    .map((account) => account.linkedChartAccountCode)
    .filter((code) => code && !isRetiredPostingAccount(code));

  const chartAccounts = await ChartOfAccount.find({
    accountCode: { $in: linkedCodes },
    status: "Active",
    accountCategory: "Asset",
    normalBalance: "Debit",
  })
    .session(session).select("accountCode")
    .lean();

  const validCodes = new Set(chartAccounts.map((account) => account.accountCode));
  return accounts.filter((account) => validCodes.has(account.linkedChartAccountCode));
};

const getMarketplaceReceivingAccounts = async (req, res) => {
  try {
    const accounts = await loadMarketplaceReceivingAccounts();

    return res.json({
      success: true,
      data: accounts.map(({ accountNumber, accountName, branch }) => ({
        accountNumber,
        accountName,
        branch,
      })),
    });
  } catch (error) {
    console.error("Marketplace receiving accounts error:", error.message);
    return res.status(500).json({
      success: false,
      message: "Could not load marketplace receiving accounts.",
    });
  }
};

const postMarketplacePaymentForOrder = async (order, req, receivingAccount, session, postingDate) => {
  if (order.paymentPosted) {
    return order;
  }

  const paymentAmount = Number(order.subtotal || 0);

  if (paymentAmount <= 0) {
    throw new Error("Marketplace payment amount must be greater than zero.");
  }



  const journalEntry = await postJournalEntry({
    session, entryDate: postingDate,
    memo: `Marketplace payment received for ${order.orderNumber}`,
    reference: `${order.orderNumber}-PAYMENT`,
    sourceModule: "Marketplace",
    createdBy:
      req.user?.fullName || req.user?.name || req.user?.email || "System User",
    lines: [
      {
                accountCode: receivingAccount.linkedChartAccountCode,
        debit: paymentAmount,
        credit: 0,
        description: `Marketplace payment received for ${order.orderNumber}`,
      },
      {
        accountCode: SYSTEM_ACCOUNTS.ACCOUNTS_RECEIVABLE,
        debit: 0,
        credit: paymentAmount,
        description: `Marketplace receivable cleared for ${order.orderNumber}`,
      },
    ],
  });

  order.paymentPosted = true;
  order.paymentPostedAt = new Date();
  order.paymentJournalEntryNumber = journalEntry?.entryNumber || "";
  order.paymentMethod = receivingAccount.accountType === "Cash" ? "Cash" : "Bank Transfer";

  return order;
};

const syncAssociateInventoryAfterSale = async (order, session) => {
  for (const item of order.items) {
    const associateItem = await AmazonAssociateItem.findOne({
      itemNumber: item.itemNumber,
    }).session(session);

    if (!associateItem) continue;

    const quantitySold = Number(item.quantity || 0);
    const lineRevenue = Number(item.lineTotal || 0);

    const estimatedCost =
      Number(associateItem.costPrice || 0) * quantitySold;

    associateItem.quantityInStock = Math.max(
      0,
      Number(associateItem.quantityInStock || 0) - quantitySold
    );

    associateItem.unitsSold =
      Number(associateItem.unitsSold || 0) + quantitySold;

    associateItem.totalRevenue =
      Number(associateItem.totalRevenue || 0) + lineRevenue;

    associateItem.totalProfit =
      Number(associateItem.totalProfit || 0) +
      (lineRevenue - estimatedCost);

    await associateItem.save({session});
  }
};

const submitMarketplaceOrder = async (req, res) => {
  try {
    const customerKey = getCustomerKey(req);

    if (!customerKey) {
      return res.status(401).json({
        success: false,
        message: "Customer not identified",
      });
    }

    const cart = await MarketplaceCart.findOne({ customerKey });

    if (!cart || !cart.items || cart.items.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Your cart is empty",
      });
    }

    const order = await MarketplaceOrder.create({
      orderNumber: createOrderNumber(),
      customerKey,
      customerName: req.user?.name || req.user?.fullName || "",
      customerEkonId: req.user?.ekonId || req.user?.customerEkonId || "",
      items: cart.items,
      subtotal: cart.subtotal,
      customerNote: req.body?.customerNote || "",
      status: "Pending Review",
    });

    cart.items = [];
    cart.subtotal = 0;
    await cart.save();

    res.status(201).json({
      success: true,
      message: "Marketplace order request submitted successfully",
      data: order,
    });
  } catch (error) {
    console.error("Submit marketplace order error:", error);
    res.status(500).json({
      success: false,
      message: "Could not submit marketplace order",
      error: error.message,
    });
  }
};

const getMyMarketplaceOrders = async (req, res) => {
  try {
    const customerKey = getCustomerKey(req);

    if (!customerKey) {
      return res.status(401).json({
        success: false,
        message: "Customer authentication is required.",
      });
    }

    const orders = await MarketplaceOrder.find({
      customerKey,
    })
      .select(
        [
          "orderNumber",
          "customerName",
          "customerEkonId",
          "items",
          "subtotal",
          "status",
          "statusHistory.status",
          "statusHistory.note",
          "statusHistory.updatedAt",
          "customerNote",
          "createdAt",
          "updatedAt",
        ].join(" ")
      )
      .sort({ createdAt: -1 })
      .lean();

    return res.json({
      success: true,
      totalOrders: orders.length,
      data: orders,
    });
  } catch (error) {
    console.error("Get my marketplace orders error:", error);

    return res.status(500).json({
      success: false,
      message: "Could not load marketplace orders",
    });
  }
};

const getAllMarketplaceOrders = async (req, res) => {
  try {
    const orders = await MarketplaceOrder.find().sort({ createdAt: -1 });

    res.json({
      success: true,
      data: orders,
    });
  } catch (error) {
    console.error("Get all marketplace orders error:", error);
    res.status(500).json({
      success: false,
      message: "Could not load marketplace orders",
    });
  }
};

const updateMarketplaceOrderStatus = async (req, res) => {
  try {
    const { orderNumber } = req.params;
    const { status, note } = req.body;

    const allowedStatuses = [
      "Pending Review",
      "Approved",
      "Awaiting Payment",
      "Paid",
      "Preparing",
      "Ready For Pickup",
      "Out For Delivery",
      "Completed",
      "Cancelled",
    ];

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid marketplace order status",
      });
    }

    const order = await MarketplaceOrder.db.transaction(async session => {
      const current = await MarketplaceOrder.findOne({orderNumber}).session(session);
      if (!current) conflict("Order missing.");
      if (status === "Paid") {
        assertUnposted(current);
        if (await MarketplaceInvoice.exists({orderNumber}).session(session))
          conflict("An invoice already exists. Check its balance and use POS.");
        const accounts = await loadMarketplaceReceivingAccounts(session);
        const account = accounts.find(a => a.accountNumber === req.body.receivingAccountNumber);
        if (!account) conflict("Select an active JMD bank or cash account.");
        const date = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Jamaica" });
        await postMarketplacePaymentForOrder(current, req, account, session, date);
        await recordSale(current, req, session, date, current.subtotal);
        await AccountTransaction.create([{
          transactionNumber: "TRN-MKT-"+orderNumber,
          accountNumber: account.accountNumber, accountName: account.accountName,
          linkedChartAccountCode: account.linkedChartAccountCode,
          journalEntryNumber: current.paymentJournalEntryNumber,
          ledgerReference: current.paymentJournalEntryNumber, transactionType: "Deposit",
          amount: current.subtotal, paymentMethod: current.paymentMethod,
          customerName: current.customerName, customerEkonId: current.customerEkonId,
          reference: orderNumber
        }], {session});
      } else if ((current.paymentPosted || current.accountingPosted) && ["Cancelled","Approved","Pending Review","Awaiting Payment"].includes(status)) {
        conflict("Review the posted payment before changing this status.");
      }
      if (["Completed","Out For Delivery"].includes(status) && !current.paymentPosted)
        conflict("Confirm the full payment before handing over this order.");
      current.status = status;
      current.statusHistory.push({status,note:note||"",updatedBy:req.user?.fullName||req.user?.email||"Staff",updatedAt:new Date()});
      await current.save({session});
      return current;
    });

    res.json({
      success: true,
      message: "Marketplace order status updated",
      data: order,
    });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({success:false,message:error.message});
    console.error("Update marketplace order error:", error);
    res.status(500).json({
      success: false,
      message: "Could not update marketplace order",
    });
  }
};

function assertUnposted(order) {
  if (!order || !order.items.length || order.paymentPosted || order.inventoryDeducted ||
      order.accountingPosted || ["Paid","Cancelled","Completed"].includes(order.status))
    conflict("Review order status, stock and previous postings before collecting.");
}

async function recordSale(order, req, session, date, amount) {
  await deductInventoryForOrder(order, session);
  order.grossProfit = amount - order.costOfGoodsSold;
  await postMarketplaceAccountingForOrder(order, req, session, date, amount);
  await syncAssociateInventoryAfterSale(order, session);
}

async function postInvoiceSale(invoice, req, session, date, journal, method, previousPaid) {
  const order = await MarketplaceOrder.findOne({orderNumber:invoice.orderNumber}).session(session);
  if (!order || order.customerKey !== invoice.customerKey || order.subtotal !== invoice.subtotal ||
      await MarketplaceInvoice.countDocuments({orderNumber:invoice.orderNumber}).session(session) !== 1)
    conflict("Review the order and invoice match.");
  if (previousPaid === 0) {
    assertUnposted(order);
    await recordSale(order, req, session, date, invoice.finalTotal);
  } else if (!order.inventoryDeducted || !order.accountingPosted || order.paymentPosted ||
             order.status === "Cancelled" || !order.journalEntryNumber) {
    conflict("Review existing partial payments and stock before collecting.");
  }
  if (invoice.status === "Paid") {
    order.paymentPosted = true;
    order.paymentPostedAt = new Date();
    order.paymentMethod = method;
    order.paymentJournalEntryNumber = journal.entryNumber;
    order.status = "Paid";
    order.statusHistory.push({status:"Paid",note:"POS "+invoice.invoiceNumber,
      updatedBy:req.user?.fullName||"Staff",updatedAt:new Date()});
  }
  await order.save({session});
}

module.exports = {
  postInvoiceSale,
  submitMarketplaceOrder,
  getMyMarketplaceOrders,
  getAllMarketplaceOrders,
  updateMarketplaceOrderStatus,
  getMarketplaceReceivingAccounts,
};