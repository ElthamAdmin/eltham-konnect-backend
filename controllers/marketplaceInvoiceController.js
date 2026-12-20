const MarketplaceInvoice = require("../models/MarketplaceInvoice");
const MarketplaceOrder = require("../models/MarketplaceOrder");
const AmazonAssociateItem = require("../models/AmazonAssociateItem");

const createInvoiceNumber = () => `MKI-${Date.now()}`;

const generateMarketplaceInvoice = async (req, res) => {
  try {
    const { orderNumber } = req.params;
    const { deliveryFee = 0, discount = 0 } = req.body;

    const invoice = await MarketplaceOrder.db.transaction(async session => {
      const order = await MarketplaceOrder.findOne({ orderNumber }).session(session);

      if (!order || order.paymentPosted || order.accountingPosted || order.inventoryDeducted ||
          ["Paid","Cancelled","Completed"].includes(order.status) ||
          await MarketplaceInvoice.exists({orderNumber}).session(session))
        throw Object.assign(Error("Check order status, invoice and payment history."),{statusCode:409});

      const subtotal = Number(order.subtotal || 0);
      const finalTotal = Math.max(
        0,
        subtotal + Number(deliveryFee || 0) - Number(discount || 0)
      );

      if (!(finalTotal > 0) || Number(deliveryFee)<0 || Number(discount)<0)
        throw Object.assign(Error("Check invoice charges."),{statusCode:400});
      const [invoice] = await MarketplaceInvoice.create([{
        invoiceNumber: createInvoiceNumber(),
        orderNumber: order.orderNumber,
        customerKey: order.customerKey,
        customerName: order.customerName,
        customerEkonId: order.customerEkonId,
        items: order.items,
        subtotal,
        deliveryFee: Number(deliveryFee || 0),
        discount: Number(discount || 0),
        finalTotal,
        status: "Unpaid", balanceDue:finalTotal,
      }],{session});

      order.status = "Awaiting Payment";
      order.statusHistory.push({
        status: "Awaiting Payment",
        note: `Marketplace invoice ${invoice.invoiceNumber} generated`,
        updatedBy: req.user?.fullName || req.user?.name || req.user?.email || "System User",
        updatedAt: new Date(),
      });

      await order.save({session});
      return invoice;

    });
    res.status(201).json({
      success: true,
      message: "Marketplace invoice generated successfully",
      data: invoice,
    });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({success:false,message:error.message});
    console.error("Generate marketplace invoice error:", error);
    res.status(500).json({
      success: false,
      message: "Could not generate marketplace invoice",
      error: error.message,
    });
  }
};

const getAllMarketplaceInvoices = async (req, res) => {
  try {
    const invoices = await MarketplaceInvoice.find().sort({ createdAt: -1 });

    res.json({
      success: true,
      data: invoices,
    });
  } catch (error) {
    console.error("Get marketplace invoices error:", error);
    res.status(500).json({
      success: false,
      message: "Could not load marketplace invoices",
    });
  }
};

const getMyMarketplaceInvoices = async (req, res) => {
  try {
    const customerKey =
      req.user?.ekonId ||
      req.user?.customerEkonId ||
      req.user?.id ||
      req.user?._id ||
      req.user?.email;

    const invoices = await MarketplaceInvoice.find({ customerKey }).sort({
      createdAt: -1,
    });

    res.json({
      success: true,
      data: invoices,
    });
  } catch (error) {
    console.error("Get my marketplace invoices error:", error);
    res.status(500).json({
      success: false,
      message: "Could not load your marketplace invoices",
    });
  }
};

const updateMarketplaceInvoicePaymentLink = async (req, res) => {
  try {
    const { invoiceNumber } = req.params;
    const { paymentLink } = req.body;

    const invoice = await MarketplaceInvoice.findOne({ invoiceNumber });

    if (!invoice) {
      return res.status(404).json({
        success: false,
        message: "Marketplace invoice not found",
      });
    }

    invoice.paymentLink = paymentLink || "";
    await invoice.save();

    res.json({
      success: true,
      message: "Marketplace invoice payment link updated",
      data: invoice,
    });
  } catch (error) {
    console.error("Update marketplace invoice payment link error:", error);
    res.status(500).json({
      success: false,
      message: "Could not update payment link",
    });
  }
};

const markMarketplaceInvoicePaid = (req,res) => res.status(409).json({
  success:false,message:"Use POS to collect the invoice and post payment."
});

const updateMarketplaceInvoiceCharges = async (req, res) => {
  try {
    const { invoiceNumber } = req.params;
    const { deliveryFee = 0, discount = 0 } = req.body;

    const invoice = await MarketplaceInvoice.findOne({ invoiceNumber });

    if (!invoice) {
      return res.status(404).json({
        success: false,
        message: "Marketplace invoice not found",
      });
    }

    if (invoice.status !== "Unpaid" || invoice.amountPaid || invoice.posDiscountAppliedAt) {
      return res.status(400).json({
        success: false,
        message: "Cannot adjust charges after invoice is paid",
      });
    }

    invoice.deliveryFee = Number(deliveryFee || 0);
    invoice.discount = Number(discount || 0);
    invoice.finalTotal = Math.max(
      0,
      Number(invoice.subtotal || 0) +
        Number(invoice.deliveryFee || 0) -
        Number(invoice.discount || 0)
    );

    if (!(invoice.finalTotal > 0) || invoice.discount < 0 || invoice.deliveryFee < 0)
      return res.status(400).json({success:false,message:"Check invoice charges."});
    invoice.balanceDue=invoice.finalTotal;
    await invoice.save();

    res.json({
      success: true,
      message: "Marketplace invoice charges updated",
      data: invoice,
    });
  } catch (error) {
    console.error("Update marketplace invoice charges error:", error);
    res.status(500).json({
      success: false,
      message: "Could not update marketplace invoice charges",
    });
  }
};

module.exports = {
  generateMarketplaceInvoice,
  getAllMarketplaceInvoices,
  getMyMarketplaceInvoices,
  updateMarketplaceInvoicePaymentLink,
  markMarketplaceInvoicePaid,
  updateMarketplaceInvoiceCharges,
};