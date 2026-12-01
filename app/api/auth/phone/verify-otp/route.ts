import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { doc, getDoc, collection, query, where, getDocs } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { formatIndianPhoneNumber } from "@/lib/whatsappService";

export function verifySignedOtpToken(
  phone: string,
  otp: string,
  token: string
): { valid: boolean; reason?: string } {
  try {
    const secret = process.env.WHATSAPP_API_TOKEN || "tenopilot_phone_auth_salt_secret";
    const raw = Buffer.from(token, "base64url").toString("utf-8");
    const { payload, signature } = JSON.parse(raw);

    const expectedSig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
    if (signature !== expectedSig) {
      return { valid: false, reason: "Invalid verification token signature." };
    }

    const data = JSON.parse(payload);
    if (data.phone !== phone) {
      return { valid: false, reason: "Phone number mismatch." };
    }

    if (Date.now() > data.expiresAt) {
      return { valid: false, reason: "This OTP code has expired. Please request a new code." };
    }

    const expectedHash = crypto
      .createHmac("sha256", secret)
      .update(`${phone}:${otp}:${data.expiresAt}`)
      .digest("hex");

    if (data.otpHash !== expectedHash) {
      return { valid: false, reason: "Incorrect 6-digit OTP code. Please check and try again." };
    }

    return { valid: true };
  } catch {
    return { valid: false, reason: "Invalid verification token format." };
  }
}

function generatePhoneAuthCredentials(phone: string) {
  // Primary credential secret is decoupled from WHATSAPP_API_TOKEN so rotating Meta tokens never locks out phone users
  const primarySecret = process.env.PHONE_AUTH_SECRET || "tenopilot_phone_auth_salt_secret";
  const authEmail = `phone_${phone}@phone.tenopilot.auth`;
  const authSecret = crypto
    .createHmac("sha256", primarySecret)
    .update(`tp_auth_phone_${phone}`)
    .digest("hex");

  // Build fallback credential candidates for accounts created under rotated WHATSAPP_API_TOKEN or legacy salts
  const candidateSecrets = new Set<string>();
  if (process.env.LEGACY_PHONE_AUTH_SECRETS) {
    process.env.LEGACY_PHONE_AUTH_SECRETS.split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((s) => candidateSecrets.add(s));
  }
  if (process.env.WHATSAPP_API_TOKEN) {
    candidateSecrets.add(process.env.WHATSAPP_API_TOKEN);
  }
  candidateSecrets.add("tenopilot_phone_auth_salt_secret");
  candidateSecrets.delete(primarySecret);

  const fallbackAuthSecrets = Array.from(candidateSecrets).map((sec) =>
    crypto
      .createHmac("sha256", sec)
      .update(`tp_auth_phone_${phone}`)
      .digest("hex")
  );

  return { authEmail, authSecret, fallbackAuthSecrets };
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const rawPhone = body?.phone;
    const rawOtp = body?.otp;
    const verificationToken = body?.verificationToken;

    if (!rawPhone || !rawOtp) {
      return NextResponse.json(
        { success: false, message: "Both phone number and OTP code are required." },
        { status: 400 }
      );
    }

    const cleanPhone = formatIndianPhoneNumber(rawPhone);
    const cleanOtp = String(rawOtp).trim();

    if (cleanOtp.length !== 6 || !/^\d{6}$/.test(cleanOtp)) {
      return NextResponse.json(
        { success: false, message: "Please enter a valid 6-digit OTP code." },
        { status: 400 }
      );
    }

    // 1. Verify Signed Token
    if (!verificationToken || typeof verificationToken !== "string") {
      return NextResponse.json(
        { success: false, message: "Verification session missing. Please request a new code." },
        { status: 400 }
      );
    }

    const verificationResult = verifySignedOtpToken(cleanPhone, cleanOtp, verificationToken);
    if (!verificationResult.valid) {
      return NextResponse.json(
        { success: false, message: verificationResult.reason || "Invalid OTP code." },
        { status: 400 }
      );
    }

    // 2. Generate deterministic Firebase Auth credentials (with legacy fallback secrets for seamless migration)
    const { authEmail, authSecret, fallbackAuthSecrets } = generatePhoneAuthCredentials(cleanPhone);

    // 3. Check existing user doc safely in Firestore
    let existingProfile: any = null;
    let isFullyOnboarded = false;

    try {
      if (db) {
        const pure10 = cleanPhone.replace(/\D/g, "").slice(-10);

        // 🌟 3A. CHECK STAFF_ACCOUNTS FIRST: If phone is enrolled as Staff, bind to Organization & Property
        try {
          let matchedStaffDoc: any = null;
          const staffQ = query(collection(db, "staff_accounts"), where("purePhone", "==", pure10));
          const staffSnap = await getDocs(staffQ);

          if (!staffSnap.empty) {
            matchedStaffDoc = staffSnap.docs[0].data();
          } else {
            // Fallback scan for documents where phone was stored with country code/spaces
            const allStaffSnap = await getDocs(collection(db, "staff_accounts"));
            for (const sDoc of allStaffSnap.docs) {
              const sData = sDoc.data();
              const sPhone = (sData.phone || "").replace(/\D/g, "").slice(-10);
              if (sPhone === pure10) {
                matchedStaffDoc = sData;
                break;
              }
            }
          }

          if (matchedStaffDoc && (matchedStaffDoc.role === "admin" || matchedStaffDoc.role === "receptionist")) {
            const staffPropId = matchedStaffDoc.assignedPropertyId || (Array.isArray(matchedStaffDoc.assignedPropertyIds) ? matchedStaffDoc.assignedPropertyIds[0] : "");
            existingProfile = {
              uid: matchedStaffDoc.id || `staff_${pure10}`,
              email: matchedStaffDoc.email || authEmail,
              displayName: matchedStaffDoc.name || "Staff Member",
              phone: cleanPhone,
              role: matchedStaffDoc.role,
              assignedPropertyId: staffPropId,
              assignedPropertyIds: matchedStaffDoc.assignedPropertyIds || [staffPropId],
              propertyName: matchedStaffDoc.propertyName || "Assigned Property",
              organizationId: matchedStaffDoc.organizationId || matchedStaffDoc.orgId || "",
              isStaff: true,
              securityPin: matchedStaffDoc.securityPin || null,
              hasSetPin: Boolean(matchedStaffDoc.hasSetPin || matchedStaffDoc.securityPin),
              onboardingCompleted: true,
              subscriptionStatus: "ACTIVE_PRO",
              plan: "ORGANIZATION_STAFF",
            };
            isFullyOnboarded = true;
          }
        } catch (staffErr) {
          console.warn("Notice checking staff_accounts in verify-otp:", staffErr);
        }

        // 🌟 3B. CHECK USERS COLLECTION (For PG Owners & Standard Users)
        if (!existingProfile) {
          const candidateDocs: any[] = [];

          // 1. Try 10-digit format (e.g. 9206651295)
          const phoneQ1 = query(collection(db, "users"), where("phone", "==", pure10));
          const phoneSnap1 = await getDocs(phoneQ1);
          phoneSnap1.docs.forEach((d) => candidateDocs.push({ ...d.data(), id: d.id, uid: d.id }));

          // 2. Try 12-digit format (e.g. 919206651295)
          const phoneQ2 = query(collection(db, "users"), where("phone", "==", `91${pure10}`));
          const phoneSnap2 = await getDocs(phoneQ2);
          phoneSnap2.docs.forEach((d) => candidateDocs.push({ ...d.data(), id: d.id, uid: d.id }));

          // 3. Try authEmail
          const emailQ = query(collection(db, "users"), where("email", "==", authEmail));
          const emailSnap = await getDocs(emailQ);
          emailSnap.docs.forEach((d) => candidateDocs.push({ ...d.data(), id: d.id, uid: d.id }));

          if (candidateDocs.length > 0) {
            let latestExpiryMs = 0;
            let authPlanExpiresAt: string | null = null;
            let authPlan = "10_DAY_TRIAL";
            let authSubPlan = "trial";
            let authStatus = "TRIAL";

            candidateDocs.forEach((d) => {
              const expTime = d.planExpiresAt ? new Date(d.planExpiresAt).getTime() : 0;
              const isPro =
                d.subscriptionStatus === "ACTIVE_PRO" ||
                d.plan === "PRO_MONTHLY" ||
                d.plan === "PRO_ANNUAL" ||
                d.plan === "VIP_PASS" ||
                d.subscriptionPlan === "pro";

              if (isPro) {
                authStatus = "ACTIVE_PRO";
                authSubPlan = "pro";
                authPlan = d.plan || "PRO_MONTHLY";
              }
              if (expTime > latestExpiryMs) {
                latestExpiryMs = expTime;
                authPlanExpiresAt = d.planExpiresAt;
              }
            });

            const scored = candidateDocs.map((docData) => {
              let score = 0;
              const isPro =
                docData.subscriptionStatus === "ACTIVE_PRO" ||
                docData.plan === "PRO_MONTHLY" ||
                docData.plan === "PRO_ANNUAL" ||
                docData.plan === "VIP_PASS" ||
                docData.subscriptionPlan === "pro" ||
                (docData.planExpiresAt && new Date(docData.planExpiresAt).getTime() > Date.now());
              if (isPro) score += 1000;
              if (docData.onboardingCompleted === true) score += 100;
              if (docData.assignedPropertyId) score += 50;
              if (docData.email && !docData.email.startsWith("phone_") && !docData.email.includes("tenopilot.auth")) score += 25;
              if (docData.uid && !docData.uid.startsWith("phone_")) score += 10;
              return { docData, score };
            });
            scored.sort((a, b) => b.score - a.score);
            existingProfile = scored[0].docData;

            if (authStatus === "ACTIVE_PRO") {
              existingProfile.subscriptionStatus = "ACTIVE_PRO";
              existingProfile.subscriptionPlan = "pro";
              existingProfile.plan = authPlan;
            }
            if (authPlanExpiresAt && (!existingProfile.planExpiresAt || new Date(authPlanExpiresAt).getTime() > new Date(existingProfile.planExpiresAt).getTime())) {
              existingProfile.planExpiresAt = authPlanExpiresAt;
            }
          }

          if (existingProfile?.onboardingCompleted === true && existingProfile?.assignedPropertyId) {
            isFullyOnboarded = true;
          }
        }
      }
    } catch (e) {
      console.warn("Notice checking existing user in verify-otp:", e);
    }

    return NextResponse.json({
      success: true,
      message: "Phone number verified successfully!",
      phone: cleanPhone,
      authEmail,
      authSecret,
      fallbackAuthSecrets,
      userExists: Boolean(existingProfile),
      isFullyOnboarded,
      destination: isFullyOnboarded ? "PIN_PROMPT" : "/welcome",
      existingProfile: existingProfile || null,
    });
  } catch (error: any) {
    console.error("POST /api/auth/phone/verify-otp error:", error);
    return NextResponse.json(
      { success: false, message: error?.message || "Internal server error." },
      { status: 500 }
    );
  }
}
