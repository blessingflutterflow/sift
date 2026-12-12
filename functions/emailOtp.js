/**
 * Sift Cloud Functions — email verification (replaces Twilio SMS/WhatsApp as
 * the login channel; Twilio billed per-verification regardless of channel,
 * email delivery via Resend is ~15x cheaper for South Africa). Phone is still
 * collected during profile setup but is no longer OTP-verified — it's used
 * for ride-contact purposes only.
 *
 * Flow:
 *   sendEmailOtp(email)        → we email a 6-digit code via Resend
 *   verifyEmailOtp(email,code) → we check the code; on success get-or-create
 *                                a Firebase Auth user for that email and
 *                                return a custom token the app signs in with.
 *
 * RESEND_API_KEY is the same Functions secret already used by receipts.js.
 * DELIVERABILITY NOTE (same as receipts.js): until a domain is verified on
 * Resend, delivery only works to the Resend account's own email. Verify a
 * domain (adds SPF/DKIM) before this reaches real users.
 */
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");

const RESEND_API_KEY = defineSecret("RESEND_API_KEY");
const REGION = "europe-west1";
const db = () => admin.firestore();

const FROM = "Sift <otp@avisotech.org>";
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_CHECK_ATTEMPTS = 5;

const OTP_THROTTLE = { minIntervalMs: 45 * 1000, maxPerHour: 6 };

// DEV/TEST: fixed-code login that skips Resend entirely, for Play Store
// reviewers and local testing. Maps to the same seeded accounts seedDemo.js
// creates (now also carrying this email on the Auth record).
// ⚠️ Empty this object before launch.
const TEST_EMAILS = {
  "demo.driver@sift.co.za": "123456",
  "demo.rider@sift.co.za": "123456",
};

function normalizeEmail(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned) ? cleaned : null;
}

function generateCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

/** Allow at most one send per 45s and 6 per hour per email — same shape as
 * the phone throttle in index.js, just keyed by email. */
async function allowOtpSend(email) {
  const ref = db().collection("email_otp_throttle").doc(email);
  return db().runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    const now = Date.now();
    const sends = ((snap.data() || {}).sends || []).filter(
      (t) => now - t < 60 * 60 * 1000
    );
    if (sends.length >= OTP_THROTTLE.maxPerHour) return false;
    if (
      sends.length &&
      now - sends[sends.length - 1] < OTP_THROTTLE.minIntervalMs
    ) {
      return false;
    }
    sends.push(now);
    txn.set(ref, {
      sends,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return true;
  });
}

async function sendEmail({ to, subject, html }) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY.value()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: FROM, to: [to], subject, html }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body?.message || `Resend failed (${res.status})`);
  }
  return body;
}

function codeHtml(code) {
  return `
  <div style="background:#f5f5f7;padding:24px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;">
    <div style="max-width:420px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #ececf0;">
      <div style="background:#FF6B2C;padding:24px;color:#fff;">
        <div style="font-size:22px;font-weight:800;">Sift</div>
      </div>
      <div style="padding:24px;text-align:center;">
        <p style="margin:0 0 16px;color:#2D2E39;font-size:15px;">Your verification code</p>
        <div style="font-size:34px;font-weight:800;letter-spacing:6px;color:#2D2E39;">${code}</div>
        <p style="margin:16px 0 0;color:#a7aab2;font-size:13px;">Expires in 10 minutes.</p>
      </div>
    </div>
  </div>`;
}

exports.sendEmailOtp = onCall(
  { region: REGION, secrets: [RESEND_API_KEY], enforceAppCheck: false },
  async (req) => {
    const email = normalizeEmail(req.data?.email);
    logger.info("sendEmailOtp", { raw: req.data?.email, normalized: email });
    if (!email) {
      throw new HttpsError("invalid-argument", "A valid email is required.");
    }

    if (TEST_EMAILS[email]) {
      logger.info("sendEmailOtp test bypass", { email });
      return { sent: true };
    }

    if (!(await allowOtpSend(email))) {
      throw new HttpsError(
        "resource-exhausted",
        "Too many codes requested. Please wait a minute and try again."
      );
    }

    const code = generateCode();
    await db()
      .collection("email_otp")
      .doc(email)
      .set({
        code,
        expiresAt: Date.now() + CODE_TTL_MS,
        attempts: 0,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

    try {
      await sendEmail({
        to: email,
        subject: `${code} is your Sift verification code`,
        html: codeHtml(code),
      });
      return { sent: true };
    } catch (err) {
      logger.error("sendEmailOtp failed", err);
      throw new HttpsError("internal", "Could not send the verification code.");
    }
  }
);

exports.verifyEmailOtp = onCall(
  { region: REGION, enforceAppCheck: false },
  async (req) => {
    const email = normalizeEmail(req.data?.email);
    const code = req.data?.code;
    logger.info("verifyEmailOtp", {
      raw: req.data?.email,
      normalized: email,
      codeLen: code ? String(code).length : 0,
    });
    if (!email || !code) {
      throw new HttpsError("invalid-argument", "Email and code are required.");
    }

    if (TEST_EMAILS[email]) {
      if (String(code) !== TEST_EMAILS[email]) {
        throw new HttpsError("unauthenticated", "The code is incorrect or expired.");
      }
      logger.info("verifyEmailOtp test bypass", { email });
    } else {
      const ref = db().collection("email_otp").doc(email);
      const snap = await ref.get();
      const data = snap.data();

      if (!data || Date.now() > data.expiresAt) {
        throw new HttpsError("deadline-exceeded", "Your code expired. Request a new one.");
      }
      if (data.attempts >= MAX_CHECK_ATTEMPTS) {
        await ref.delete();
        throw new HttpsError("deadline-exceeded", "Too many attempts. Request a new code.");
      }
      if (String(code) !== data.code) {
        await ref.update({ attempts: admin.firestore.FieldValue.increment(1) });
        throw new HttpsError("unauthenticated", "That code is incorrect.");
      }
      await ref.delete(); // consume — one-time use
    }

    // Get-or-create the Firebase user keyed by email.
    let user;
    try {
      user = await admin.auth().getUserByEmail(email);
    } catch (e) {
      if (e && e.code === "auth/user-not-found") {
        user = await admin.auth().createUser({ email });
      } else {
        logger.error("verifyEmailOtp user lookup failed", e);
        throw new HttpsError("internal", "Could not complete sign-in.");
      }
    }

    const token = await admin.auth().createCustomToken(user.uid);
    return { token, uid: user.uid };
  }
);
