/**
 * Rider identity verification — compares the face on the uploaded ID to a
 * live selfie using a cheap vision LLM (Gemini 2.5 Flash Lite via
 * OpenRouter), not AWS Rekognition and not on-device ML. Both approaches
 * before this one had problems (AWS costs per check; the on-device
 * MobileFaceNet match wasn't reliable), so this just asks a model to look
 * at both photos and judge.
 *
 * Images are already in Storage (verifications/{uid}/id.jpg + selfie.jpg —
 * uploaded by the app before calling this function); we fetch them here
 * with admin credentials and send them to OpenRouter as base64 data URIs.
 *
 * We're deliberately not running a strict fraud gate — anything that
 * produces a usable result is fine for now. Borderline cases go to manual
 * admin review instead of being auto-rejected.
 */
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");

const OPENROUTER_API_KEY = defineSecret("OPENROUTER_API_KEY");
const REGION = "europe-west1";
const MODEL = "google/gemini-2.5-flash-lite";

const db = () => admin.firestore();

async function downloadAsDataUri(path) {
  const [buffer] = await admin.storage().bucket().file(path).download();
  return `data:image/jpeg;base64,${buffer.toString("base64")}`;
}

const PROMPT = `You are checking a ride-hailing rider's identity. You'll see two photos: an ID document photo, then a live selfie. Decide whether they show the same person.

Reply with ONLY a JSON object, no markdown, no commentary:
{"match": true|false, "confidence": 0-100, "reason": "one short sentence"}

"match" is your best judgment. "confidence" is how sure you are. If either photo doesn't clearly show a face, set "match": false and explain in "reason".`;

async function askOpenRouter(idDataUri, selfieDataUri) {
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY.value()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: PROMPT },
            { type: "text", text: "ID photo:" },
            { type: "image_url", image_url: { url: idDataUri } },
            { type: "text", text: "Selfie:" },
            { type: "image_url", image_url: { url: selfieDataUri } },
          ],
        },
      ],
    }),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body?.error?.message || `OpenRouter failed (${res.status})`);
  }

  const text = body?.choices?.[0]?.message?.content || "";
  const jsonText = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  const parsed = JSON.parse(jsonText);
  if (typeof parsed.match !== "boolean") throw new Error("Unexpected model response shape");
  return parsed;
}

exports.verifyRiderIdentity = onCall(
  { region: REGION, secrets: [OPENROUTER_API_KEY] },
  async (req) => {
    const uid = req.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Sign in required.");

    let idDataUri, selfieDataUri;
    try {
      [idDataUri, selfieDataUri] = await Promise.all([
        downloadAsDataUri(`verifications/${uid}/id.jpg`),
        downloadAsDataUri(`verifications/${uid}/selfie.jpg`),
      ]);
    } catch (err) {
      logger.error("verifyRiderIdentity: couldn't read uploaded photos", err);
      throw new HttpsError("invalid-argument", "Upload both photos before submitting.");
    }

    let result;
    try {
      result = await askOpenRouter(idDataUri, selfieDataUri);
    } catch (err) {
      logger.error("verifyRiderIdentity: model call failed", err);
      throw new HttpsError("internal", "Could not verify right now. Try again.");
    }

    const { match, confidence = 0, reason = "" } = result;
    const status = !match ? "rejected" : confidence >= 70 ? "approved" : "pending";

    await db().collection("users").doc(uid).set(
      {
        verificationStatus: status,
        faceMatchScore: confidence,
        faceMatchReason: reason,
        verifiedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    logger.info("rider verification", { uid, status, confidence, reason });
    return { status, confidence };
  }
);
