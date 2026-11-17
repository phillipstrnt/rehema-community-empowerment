import crypto from "node:crypto";
import express from "express";
import rateLimit from "express-rate-limit";
import { Donation, Notification } from "./models.js";

const router = express.Router();
const apiBase = "https://api.flutterwave.com/v3";
const initializeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many checkout attempts. Please wait a few minutes and try again." },
});
const verifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many payment checks. Please wait a few minutes and try again." },
});

const isEmail = (value) =>
  typeof value === "string" &&
  value.length <= 254 &&
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

const getClientOrigin = () => {
  const configuredOrigin = (process.env.CLIENT_URL || "http://localhost:5173")
    .split(",")[0]
    .trim();
  const parsed = new URL(configuredOrigin);
  if (process.env.NODE_ENV === "production" && parsed.protocol !== "https:") {
    throw Object.assign(new Error("Secure donation checkout is not configured."), { status: 503 });
  }
  return parsed.origin;
};

async function verifyWithFlutterwave(transactionId) {
  if (!process.env.FLW_SECRET_KEY) throw Object.assign(new Error("Flutterwave is not configured."), { status: 503 });
  const response = await fetch(`${apiBase}/transactions/${encodeURIComponent(transactionId)}/verify`, {
    headers: { Authorization: `Bearer ${process.env.FLW_SECRET_KEY}` },
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.status !== "success" || !result.data) {
    throw Object.assign(new Error("Flutterwave could not verify this payment."), { status: 502 });
  }
  return result.data;
}

async function confirmDonation(transactionId, expectedReference = null) {
  const transaction = await verifyWithFlutterwave(transactionId);
  if (String(transaction.id) !== String(transactionId)) {
    throw Object.assign(new Error("Flutterwave transaction ID did not match."), { status: 400 });
  }
  if (expectedReference && transaction.tx_ref !== expectedReference) {
    throw Object.assign(new Error("Flutterwave reference did not match this donation."), { status: 400 });
  }
  const donation = await Donation.findOne({ reference: transaction.tx_ref, method: "flutterwave" });
  if (!donation) throw Object.assign(new Error("Donation reference was not found."), { status: 404 });
  const amountMatches = Number(transaction.amount) >= donation.amount;
  const matches = transaction.status === "successful" && transaction.currency === donation.currency && amountMatches;
  if (matches && donation.status !== "confirmed") {
    const updatedDonation = await Donation.findOneAndUpdate(
      { _id: donation._id, status: { $ne: "confirmed" } },
      { $set: { status: "confirmed", gatewayTransactionId: String(transaction.id) } },
      { new: true, runValidators: true }
    );
    if (updatedDonation) {
      await Notification.create({
        title: "Online donation confirmed",
        message: `A Flutterwave donation of ${donation.amount} ${donation.currency} was verified.`,
        type: "donation",
        link: "/admin/donations",
        read: false,
      }).catch((error) => console.error("Payment notification could not be saved:", error.message));
    }
  }
  return { success: matches, status: matches ? "confirmed" : "pending", amount: donation.amount, currency: donation.currency };
}

router.get("/providers", (_req, res) => {
  res.json({ flutterwave: Boolean(process.env.FLW_SECRET_KEY) });
});

router.post("/flutterwave/initialize", initializeLimiter, async (req, res, next) => {
  try {
    if (!process.env.FLW_SECRET_KEY) return res.status(503).json({ message: "Online payments are not configured yet. Please use bank transfer or Mobile Money." });
    const { donorName, email, phone, amount, message } = req.body || {};
    const numericAmount = Number(amount);
    if (
      typeof donorName !== "string" ||
      !donorName.trim() ||
      donorName.trim().length > 120 ||
      typeof email !== "string" ||
      !isEmail(email.trim()) ||
      !Number.isSafeInteger(numericAmount) ||
      numericAmount < 1 ||
      numericAmount > 1_000_000_000 ||
      (phone != null && (typeof phone !== "string" || phone.trim().length > 25)) ||
      (message != null && (typeof message !== "string" || message.length > 1000))
    ) {
      return res.status(400).json({ message: "Name, email, and a donation amount of at least UGX 1 are required." });
    }
    const currency = (process.env.FLW_CURRENCY || "UGX").toUpperCase();
    if (currency !== "UGX") {
      return res.status(503).json({ message: "REHEMA online donations are configured for UGX. Please use the published bank or Mobile Money details." });
    }
    const txRef = `rehema-${crypto.randomUUID()}`;
    const donation = await Donation.create({
      donorName: donorName.trim(), email: email.trim().toLowerCase(), phone: phone?.trim(),
      amount: numericAmount, currency, method: "flutterwave", reference: txRef,
      message, status: "pending",
    });
    const origin = getClientOrigin();
    const response = await fetch(`${apiBase}/payments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        tx_ref: txRef,
        amount: numericAmount,
        currency,
        redirect_url: `${origin}/donate`,
        customer: { email: donation.email, name: donation.donorName, phonenumber: donation.phone || undefined },
        customizations: { title: "REHEMA donation", description: "Support Rural Empowerment on Health Management" },
      }),
    });
    const result = await response.json().catch(() => ({}));
    let checkoutUrl;
    try {
      checkoutUrl = new URL(result.data?.link);
    } catch {
      checkoutUrl = null;
    }
    const trustedCheckoutHost =
      checkoutUrl?.protocol === "https:" &&
      (checkoutUrl.hostname === "flutterwave.com" || checkoutUrl.hostname.endsWith(".flutterwave.com"));
    if (!response.ok || result.status !== "success" || !trustedCheckoutHost) {
      donation.status = "cancelled";
      await donation.save();
      return res.status(502).json({ message: result.message || "Could not start the secure checkout. Please try again." });
    }
    return res.status(201).json({ checkoutUrl: checkoutUrl.href, reference: txRef });
  } catch (error) { return next(error); }
});

router.post("/flutterwave/verify", verifyLimiter, async (req, res, next) => {
  try {
    const { transactionId, txRef } = req.body || {};
    if (!/^\d{1,24}$/.test(String(transactionId || "")) || typeof txRef !== "string" || !/^rehema-[0-9a-f-]{36}$/i.test(txRef)) {
      return res.status(400).json({ message: "Payment reference is invalid." });
    }
    const donation = await Donation.findOne({ reference: txRef, method: "flutterwave" });
    if (!donation) return res.status(404).json({ message: "Donation reference was not found." });
    const result = await confirmDonation(transactionId, txRef);
    if (!result.success) return res.status(400).json({ message: "Payment is not confirmed yet. Please check again shortly.", status: result.status });
    return res.json(result);
  } catch (error) { return next(error); }
});

router.post("/flutterwave/webhook", async (req, res, next) => {
  try {
    const secretHash = process.env.FLW_SECRET_HASH;
    const signature = req.get("verif-hash");
    if (!secretHash || !signature || Buffer.byteLength(secretHash) !== Buffer.byteLength(signature) || !crypto.timingSafeEqual(Buffer.from(secretHash), Buffer.from(signature))) {
      return res.status(401).end();
    }
    const transactionId = req.body?.data?.id;
    if (req.body?.event === "charge.completed" && transactionId) await confirmDonation(String(transactionId));
    return res.status(200).end();
  } catch (error) { return next(error); }
});

export default router;
