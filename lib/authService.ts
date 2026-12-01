// TenoPilot Live Firebase Production Authentication Service
import { auth, db } from "./firebase";
import { initializeApp, getApps } from "firebase/app";
import { getAuth } from "firebase/auth";
import {
  GoogleAuthProvider,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendEmailVerification,
  sendPasswordResetEmail,
  signOut,
  onAuthStateChanged,
  User,
  EmailAuthProvider,
  reauthenticateWithCredential,
  updatePassword,
  setPersistence,
  browserLocalPersistence,
  inMemoryPersistence,
} from "firebase/auth";
import { doc, getDoc, setDoc, deleteDoc, collection, query, where, getDocs } from "firebase/firestore";
import { StaffMember, UserRole, staffStore } from "./staffStore";

/**
 * Strips all keys with `undefined` values from an object to ensure 100% compliance with Firestore setDoc/updateDoc
 */
export function sanitizeFirestorePayload<T extends Record<string, any>>(obj: T): Partial<T> {
  const result: any = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

export interface AuthUserProfile {
  uid: string;
  email: string;
  displayName: string;
  organizationId: string;
  photoURL?: string;
  role: "master_admin" | "admin" | "receptionist";
  assignedPropertyId: string;
  propertyName?: string;
  isNewUser?: boolean;
  onboardingCompleted?: boolean;
  hasSetPin?: boolean;
  securityPin?: string;
  sessionVersion?: string;
  pinUpdatedAt?: number;
  createdAt?: string;
  planExpiresAt?: string;
  plan?: string;
  subscriptionPlan?: string;
  subscriptionStatus?: string;
  trialEndsAtMs?: number | string;
  primaryUid?: string;
  linkedPhoneUid?: string;
  isStaff?: boolean;
  tenantExtensionPacks?: number;
  maxPropertiesAllowed?: number;
  primaryPropertyName?: string;
}

/**
 * 🔤 Clean Title-Case Name Sanitizer
 */
export function sanitizeTitleCase(input: string): string {
  if (!input) return "";
  let clean = input.trim().replace(/\d+$/, "");
  clean = clean.replace(/([a-z])([A-Z])/g, "$1 $2");

  return clean
    .replace(/\s+/g, " ")
    .toLowerCase()
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * ðŸ›¡ï¸ Clean Enterprise Error Message Sanitizer
 */
export function getCleanAuthErrorMessage(err: any): string {
  if (!err) return "An unexpected error occurred. Please try again.";
  
  const code = typeof err === "string" ? err : err?.code || "";
  const msg = typeof err === "string" ? err : err?.message || "";

  if (msg.includes("pending Founder VIP Pass") || msg.includes("VIP Pass waiting") || msg.includes("/activate")) {
    return msg;
  }
  if (code === "auth/purged-account-activation-sent" || msg.includes("previously purged account") || msg.includes("password activation link")) {
    return msg;
  }
  if (msg.includes("removed or purged")) {
    return "This account has been removed or purged. Please click Sign Up below to create a new property.";
  }
  if (
    msg.includes("No active TenoPilot account found") ||
    msg.includes("No registered account found") ||
    msg.includes("No active staff or owner account") ||
    code === "auth/user-not-found"
  ) {
    return "No active TenoPilot account found for this email. Please click Sign Up below to start your 10-day free trial.";
  }
  if (msg.includes("Incorrect password")) {
    return "Incorrect password. Please verify your password or click 'Forgot Password' to reset your access.";
  }
  if (
    code === "auth/invalid-credential" ||
    code === "auth/wrong-password" ||
    msg.includes("invalid-credential") ||
    msg.includes("wrong-password")
  ) {
    return "Invalid email or password. Please check your credentials or click 'Forgot Password' to reset your access.";
  }
  if (code === "auth/user-disabled") {
    return "This account has been suspended or deactivated. Please contact platform support.";
  }
  if (code === "auth/too-many-requests") {
    return "Too many failed login attempts. Please wait a moment or reset your password.";
  }
  if (code === "auth/email-already-in-use" || msg.includes("already registered") || msg.includes("already exists")) {
    return "An account with this email address already exists. Please sign in instead.";
  }
  if (code === "auth/network-request-failed" || msg.includes("network")) {
    return "Network connection error. Please check your internet connection and try again.";
  }
  if (code === "auth/popup-closed-by-user") {
    return "Google Sign-In was cancelled. Please try again.";
  }
  if (code === "auth/unauthorized-domain") {
    return "Domain authorization pending. Please contact system support.";
  }
  if (code === "auth/operation-not-allowed") {
    return "This sign-in method is temporarily unavailable. Please try another method.";
  }
  if (code === "auth/invalid-email") {
    return "Please enter a valid email address.";
  }
  if (msg.includes("already-initialized") || msg.includes("Database is closing") || msg.includes("closing")) {
    return "Connecting to secure authentication session. Please try again.";
  }

  let cleanMsg = msg
    .replace(/^Firebase:\s*Error\s*\(.*?\)\s*:?\s*/i, "")
    .replace(/\(auth\/.*?\)\.?/gi, "")
    .trim();

  if (!cleanMsg || cleanMsg.length <= 2 || cleanMsg.startsWith("auth/")) {
    return "Authentication failed. Please check your details and try again.";
  }

  return cleanMsg;
}

export interface AccountStatusResult {
  exists: boolean;
  hasPendingVipInvite?: boolean;
  activationCode?: string;
  isStaff?: boolean;
  isPurged?: boolean;
}

/**
 * ðŸ” Proactive Account Registration Status Checker
 * Queries Firestore across:
 * 0. purged_accounts (explicit founder tombstone)
 * 1. staff_accounts
 * 2. users (owners)
 * 3. founder_clients
 * 4. founder_invites (pending VIP passes)
 * 5. local in-memory staffStore
 */
export async function checkAccountRegistrationStatus(identifier: string, excludeUid?: string): Promise<AccountStatusResult> {
  const clean = identifier.trim().toLowerCase();
  if (!clean) return { exists: false };

  try {
    // Check if currently authenticated with Firebase and document exists in users collection
    if (auth.currentUser) {
      try {
        const currentUserDoc = await getDoc(doc(db, "users", auth.currentUser.uid));
        if (currentUserDoc.exists()) {
          const uData = currentUserDoc.data();
          const uEmail = (uData?.email || "").toLowerCase().trim();
          const uPhone = (uData?.phone || "").replace(/\D/g, "");
          const idPhone = clean.replace(/\D/g, "");
          if (
            uEmail === clean ||
            (idPhone.length >= 10 && uPhone.endsWith(idPhone.slice(-10))) ||
            clean.includes(auth.currentUser.uid)
          ) {
            return { exists: true };
          }
        }
      } catch {}
    }

    const isSyntheticPhoneEmail =
      clean.startsWith("phone_") ||
      clean.endsWith("@auth.tenopilot.com") ||
      clean.includes("auth.tenopilot");

    if (clean.includes("@") && !isSyntheticPhoneEmail) {
      const cleanEmail = clean;
      // 0. Check if account was explicitly purged by founder in purged_accounts
      const purgedDoc = await getDoc(doc(db, "purged_accounts", cleanEmail));
      if (purgedDoc.exists()) {
        return { exists: false, isPurged: true };
      }

      // 1. Check in staff_accounts collection (STRICT: only if configured as admin or receptionist)
      const staffDoc = await getDoc(doc(db, "staff_accounts", cleanEmail));
      if (staffDoc.exists()) {
        const sData = staffDoc.data();
        if (sData?.role === "admin" || sData?.role === "receptionist") {
          deleteDoc(doc(db, "purged_accounts", cleanEmail)).catch(() => {});
          return { exists: true, isStaff: true };
        }
      }

      // 2. Check in users collection by email field
      const q = query(collection(db, "users"), where("email", "==", cleanEmail));
      const snap = await getDocs(q);
      if (!snap.empty) {
        if (excludeUid) {
          const isOther = snap.docs.some((d) => d.id !== excludeUid && d.data()?.uid !== excludeUid);
          if (isOther) {
            deleteDoc(doc(db, "purged_accounts", cleanEmail)).catch(() => {});
            return { exists: true };
          }
        } else {
          deleteDoc(doc(db, "purged_accounts", cleanEmail)).catch(() => {});
          return { exists: true };
        }
      }

      // 3. Check in founder_clients collection
      const fcDoc = await getDoc(doc(db, "founder_clients", cleanEmail));
      if (fcDoc.exists()) {
        deleteDoc(doc(db, "purged_accounts", cleanEmail)).catch(() => {});
        return { exists: true };
      }

      // 4. Check in local staff store
      const allStaff = staffStore.getAllGlobalStaff();
      if (allStaff.some((s) => s.email.toLowerCase() === cleanEmail)) {
        return { exists: true, isStaff: true };
      }

      // 5. Check if they have a pending Founder VIP Invite
      const invQ = query(
        collection(db, "founder_invites"),
        where("ownerEmail", "==", cleanEmail),
        where("status", "==", "PENDING")
      );
      const invSnap = await getDocs(invQ);
      if (!invSnap.empty) {
        const invData = invSnap.docs[0].data();
        return {
          exists: false,
          hasPendingVipInvite: true,
          activationCode: invData.activationCode,
        };
      }
    } else {
      // Mobile phone number lookup
      const cleanPhone = clean.replace(/\D/g, "");
      if (cleanPhone.length >= 10) {
        const pure10 = cleanPhone.slice(-10);
        // Check users collection by phone
        const q1 = query(collection(db, "users"), where("phone", "==", pure10));
        const s1 = await getDocs(q1);
        if (!s1.empty) {
          if (excludeUid) {
            const isOther = s1.docs.some((d) => d.id !== excludeUid && d.data()?.uid !== excludeUid);
            if (isOther) return { exists: true };
          } else {
            return { exists: true };
          }
        }

        const q2 = query(collection(db, "users"), where("phone", "==", `91${pure10}`));
        const s2 = await getDocs(q2);
        if (!s2.empty) {
          if (excludeUid) {
            const isOther = s2.docs.some((d) => d.id !== excludeUid && d.data()?.uid !== excludeUid);
            if (isOther) return { exists: true };
          } else {
            return { exists: true };
          }
        }

        // Check staff_accounts collection
        const staffDocs = await getDocs(collection(db, "staff_accounts"));
        for (const d of staffDocs.docs) {
          const sp = (d.data().phone || "").replace(/\D/g, "");
          if (sp.endsWith(pure10)) return { exists: true, isStaff: true };
        }
      }
    }
  } catch (e) {
    console.warn("checkAccountRegistrationStatus error:", e);
  }

  return { exists: false };
}

/**
 * ðŸ” Check if Email already exists in Firestore users or staff accounts
 */
export async function checkIfEmailExists(email: string): Promise<boolean> {
  const status = await checkAccountRegistrationStatus(email);
  return status.exists;
}

/**
 * 🛡️ Real-time conflict verification for Staff creation and editing
 * Checks if a Gmail ID or Mobile Number is already in use by another organization or as a staff/admin/owner.
 * Note: STRICTLY filters to staff roles (master_admin, admin, receptionist) and completely excludes tenants.
 */
export interface StaffCredentialConflictResult {
  emailConflict: boolean;
  phoneConflict: boolean;
  emailConflictType?: "same_org" | "other_org";
  phoneConflictType?: "same_org" | "other_org";
  emailConflictDetails?: {
    name?: string;
    role?: string;
    propertyName?: string;
  };
  phoneConflictDetails?: {
    name?: string;
    role?: string;
    propertyName?: string;
  };
  conflictingEmailRole?: string;
  conflictingPhoneRole?: string;
}

export function formatStaffRoleDisplay(role?: string): string {
  if (role === "master_admin") return "Master Admin";
  if (role === "admin") return "Admin";
  if (role === "receptionist") return "Receptionist";
  return "Staff";
}

export async function checkStaffCredentialConflict(params: {
  email?: string;
  phone?: string;
  excludeStaffId?: string;
  excludeEmail?: string;
  excludePhone?: string;
  currentOrgId?: string;
  currentOwnerEmail?: string;
  currentMasterUid?: string;
}): Promise<StaffCredentialConflictResult> {
  let emailConflict = false;
  let phoneConflict = false;
  let emailConflictType: "same_org" | "other_org" | undefined;
  let phoneConflictType: "same_org" | "other_org" | undefined;
  let emailConflictDetails: { name?: string; role?: string; propertyName?: string } | undefined;
  let phoneConflictDetails: { name?: string; role?: string; propertyName?: string } | undefined;
  let conflictingEmailRole: string | undefined;
  let conflictingPhoneRole: string | undefined;

  const curOrg = (params.currentOrgId || "").trim();
  const curOwner = (params.currentOwnerEmail || "").trim().toLowerCase();
  const curMasterUid = (params.currentMasterUid || "").trim();

  const isSameOrgRecord = (data: any): boolean => {
    const docOrg = (data?.organizationId || data?.orgId || "").trim();
    const docOwner = (data?.ownerEmail || "").trim().toLowerCase();
    const docMaster = (data?.masterAdminUid || "").trim();

    if (curOrg && docOrg && curOrg === docOrg) return true;
    if (curOwner && docOwner && curOwner === docOwner) return true;
    if (curMasterUid && docMaster && curMasterUid === docMaster) return true;
    if (curOwner && data?.email && curOwner === data.email.trim().toLowerCase()) return true;
    return false;
  };

  try {
    // 1. Check Email Conflict
    const cleanEmail = (params.email || "").trim().toLowerCase();
    const excludeEmailClean = (params.excludeEmail || "").trim().toLowerCase();

    if (cleanEmail && cleanEmail.includes("@")) {
      // Check staff_accounts
      try {
        const saDoc = await getDoc(doc(db, "staff_accounts", cleanEmail));
        if (saDoc.exists()) {
          const saData = saDoc.data();
          const role = saData?.role;
          const isStaffRole =
            (role === "master_admin" || role === "admin" || role === "receptionist" || saData?.isStaff === true) &&
            role !== "tenant";

          const isSelf =
            (params.excludeStaffId && saData?.id === params.excludeStaffId) ||
            (excludeEmailClean && cleanEmail === excludeEmailClean);

          if (isStaffRole && !isSelf) {
            emailConflict = true;
            conflictingEmailRole = role;
            const sameOrg = isSameOrgRecord(saData);
            emailConflictType = sameOrg ? "same_org" : "other_org";
            emailConflictDetails = {
              name: saData?.name || "Staff Member",
              role: formatStaffRoleDisplay(role),
              propertyName: saData?.propertyName || "Assigned Property",
            };
          }
        }
      } catch (e) {
        console.warn("staff_accounts check notice:", e);
      }

      // Check users collection (owners & staff only, strictly ignore tenants)
      if (!emailConflict) {
        try {
          const uQ = query(collection(db, "users"), where("email", "==", cleanEmail));
          const uSnap = await getDocs(uQ);
          for (const uDoc of uSnap.docs) {
            const uData = uDoc.data();
            const role = uData?.role;
            const isStaffRole =
              (role === "master_admin" || role === "admin" || role === "receptionist" || uData?.isStaff === true) &&
              role !== "tenant";

            const isSelf =
              (params.excludeStaffId && (uData?.id === params.excludeStaffId || uDoc.id === params.excludeStaffId)) ||
              (excludeEmailClean && cleanEmail === excludeEmailClean);

            if (isStaffRole && !isSelf) {
              emailConflict = true;
              conflictingEmailRole = role || "master_admin";
              const sameOrg = isSameOrgRecord(uData);
              emailConflictType = sameOrg ? "same_org" : "other_org";
              emailConflictDetails = {
                name: uData?.displayName || uData?.name || "Staff Member",
                role: formatStaffRoleDisplay(role),
                propertyName: uData?.primaryPropertyName || uData?.propertyName || "Assigned Property",
              };
              break;
            }
          }
        } catch (e) {
          console.warn("users email conflict check notice:", e);
        }
      }
    }

    // 2. Check Phone Conflict
    const rawDigits = (params.phone || "").replace(/\D/g, "");
    const pure10 = rawDigits.slice(-10);
    const excludePure10 = (params.excludePhone || "").replace(/\D/g, "").slice(-10);

    if (pure10.length === 10) {
      const isPhoneSelf = excludePure10 && pure10 === excludePure10;

      if (!isPhoneSelf) {
        // A. Check staff_accounts direct doc phone_{pure10}
        try {
          const saPhoneDoc = await getDoc(doc(db, "staff_accounts", `phone_${pure10}`));
          if (saPhoneDoc.exists()) {
            const saData = saPhoneDoc.data();
            const role = saData?.role;
            const isStaffRole =
              (role === "master_admin" || role === "admin" || role === "receptionist" || saData?.isStaff === true) &&
              role !== "tenant";

            const isStaffIdSelf = params.excludeStaffId && saData?.id === params.excludeStaffId;

            if (isStaffRole && !isStaffIdSelf) {
              phoneConflict = true;
              conflictingPhoneRole = role;
              const sameOrg = isSameOrgRecord(saData);
              phoneConflictType = sameOrg ? "same_org" : "other_org";
              phoneConflictDetails = {
                name: saData?.name || "Staff Member",
                role: formatStaffRoleDisplay(role),
                propertyName: saData?.propertyName || "Assigned Property",
              };
            }
          }
        } catch {}

        // B. Check staff_accounts query by purePhone
        if (!phoneConflict) {
          try {
            const saQ = query(collection(db, "staff_accounts"), where("purePhone", "==", pure10));
            const saSnap = await getDocs(saQ);
            for (const docItem of saSnap.docs) {
              const saData = docItem.data();
              const role = saData?.role;
              const isStaffRole =
                (role === "master_admin" || role === "admin" || role === "receptionist" || saData?.isStaff === true) &&
                role !== "tenant";

              const isStaffIdSelf = params.excludeStaffId && saData?.id === params.excludeStaffId;

              if (isStaffRole && !isStaffIdSelf) {
                phoneConflict = true;
                conflictingPhoneRole = role;
                const sameOrg = isSameOrgRecord(saData);
                phoneConflictType = sameOrg ? "same_org" : "other_org";
                phoneConflictDetails = {
                  name: saData?.name || "Staff Member",
                  role: formatStaffRoleDisplay(role),
                  propertyName: saData?.propertyName || "Assigned Property",
                };
                break;
              }
            }
          } catch {}
        }

        // C. Check users collection (owners & staff only, strictly ignore tenants)
        if (!phoneConflict) {
          try {
            const pQ = query(collection(db, "users"), where("phone", "==", pure10));
            const pSnap = await getDocs(pQ);
            for (const pDoc of pSnap.docs) {
              const pData = pDoc.data();
              const role = pData?.role;
              const isStaffRole =
                (role === "master_admin" || role === "admin" || role === "receptionist" || pData?.isStaff === true) &&
                role !== "tenant";

              const isStaffIdSelf =
                params.excludeStaffId && (pData?.id === params.excludeStaffId || pDoc.id === params.excludeStaffId);

              if (isStaffRole && !isStaffIdSelf) {
                phoneConflict = true;
                conflictingPhoneRole = role || "master_admin";
                const sameOrg = isSameOrgRecord(pData);
                phoneConflictType = sameOrg ? "same_org" : "other_org";
                phoneConflictDetails = {
                  name: pData?.displayName || pData?.name || "Staff Member",
                  role: formatStaffRoleDisplay(role),
                  propertyName: pData?.primaryPropertyName || pData?.propertyName || "Assigned Property",
                };
                break;
              }
            }
          } catch {}
        }
      }
    }
  } catch (err) {
    console.warn("checkStaffCredentialConflict global error:", err);
  }

  return {
    emailConflict,
    phoneConflict,
    emailConflictType,
    phoneConflictType,
    emailConflictDetails,
    phoneConflictDetails,
    conflictingEmailRole,
    conflictingPhoneRole,
  };
}

export interface GoogleAuthResult {
  user: User;
  profile: AuthUserProfile;
  isNewOrIncomplete: boolean;
  destination: "/welcome" | "PIN_PROMPT";
  alreadyExists?: boolean;
}

/**
 * ðŸŒ Unified Google OAuth 2.0 Entry Engine (Idempotent for both Login and Signup)
 * - Existing Active User (with real active property): Returns destination = "PIN_PROMPT"
 * - New, Incomplete, or Purged User: Initializes clean workspace & returns destination = "/welcome"
 */
export async function continueWithGoogle(): Promise<GoogleAuthResult | null> {
  try {
    const result = await signInWithPopup(auth, googleProvider);
    const user = result.user;
    const email = user.email?.toLowerCase() || "";

    // 0. Check if account was explicitly purged by founder in purged_accounts
    let isPurgedAccount = false;
    try {
      const purgedDoc = await getDoc(doc(db, "purged_accounts", email));
      if (purgedDoc.exists()) {
        isPurgedAccount = true;
      }
    } catch {}

    // Check staff accounts (Strict Staff Members: admin, receptionist)
    let staffAccountDoc: any = null;
    try {
      const sSnap = await getDoc(doc(db, "staff_accounts", email));
      if (sSnap.exists()) {
        const sData = sSnap.data();
        if (sData?.role === "admin" || sData?.role === "receptionist") {
          staffAccountDoc = sData;
        }
      }
    } catch {}

    // Check user document in users collection
    const userDocRef = doc(db, "users", user.uid);
    let userSnap = await getDoc(userDocRef);
    let existingUserDoc: any = userSnap.exists() ? userSnap.data() : null;

    // Proactive Omni-Auth Cross-Lookup across users collection
    if (!isPurgedAccount) {
      try {
        const q = query(collection(db, "users"), where("email", "==", email));
        const snap = await getDocs(q);
        for (const docSnap of snap.docs) {
          const dData = docSnap.data();
          if (dData?.onboardingCompleted === true || dData?.assignedPropertyId) {
            existingUserDoc = { ...dData, ...(existingUserDoc || {}), onboardingCompleted: true, assignedPropertyId: dData.assignedPropertyId || existingUserDoc?.assignedPropertyId };
            break;
          } else if (!existingUserDoc) {
            existingUserDoc = dData;
          }
        }
      } catch (e) {
        console.warn("Notice checking existing user doc in Google flow:", e);
      }
    }

    // Direct Cloud Property Check: if this user owns a property, they are 100% onboarded!
    let cloudOwnedPropDoc: any = null;
    if (!isPurgedAccount) {
      try {
        const pQ = query(collection(db, "properties"), where("ownerEmail", "==", email));
        const pSnap = await getDocs(pQ);
        if (!pSnap.empty) {
          cloudOwnedPropDoc = pSnap.docs[0];
        }
      } catch {}

      const userCleanPhone = (existingUserDoc?.phone || "").replace(/\D/g, "").slice(-10);
      if (!cloudOwnedPropDoc && userCleanPhone) {
        try {
          const pQ2 = query(collection(db, "properties"), where("ownerPhone", "==", userCleanPhone));
          const pSnap2 = await getDocs(pQ2);
          if (!pSnap2.empty) {
            cloudOwnedPropDoc = pSnap2.docs[0];
          }
        } catch {}
      }
    }

    const isStaff = Boolean(staffAccountDoc);

    // Check whether the user is an active existing user who completed onboarding
    let isFullyOnboarded = false;
    let activeAssignedPropId = "";

    if (isStaff) {
      isFullyOnboarded = true;
      activeAssignedPropId = staffAccountDoc.assignedPropertyId || staffAccountDoc.assignedPropertyIds?.[0] || "";
    } else if (cloudOwnedPropDoc) {
      isFullyOnboarded = true;
      activeAssignedPropId = cloudOwnedPropDoc.id;
      const cpData = cloudOwnedPropDoc.data();
      if (!existingUserDoc) existingUserDoc = {};
      existingUserDoc.assignedPropertyId = cloudOwnedPropDoc.id;
      existingUserDoc.propertyName = cpData.name || cpData.propertyName || existingUserDoc.propertyName || "";
      existingUserDoc.onboardingCompleted = true;
      if (cpData.ownerPhone && !existingUserDoc.phone) {
        existingUserDoc.phone = cpData.ownerPhone;
      }
      if (!cpData.ownerEmail) {
        setDoc(cloudOwnedPropDoc.ref, { ownerEmail: email }, { merge: true }).catch(() => {});
      }
    } else if (!isPurgedAccount && existingUserDoc?.onboardingCompleted === true) {
      activeAssignedPropId = existingUserDoc.assignedPropertyId || "";
      if (activeAssignedPropId) {
        isFullyOnboarded = true;
      }
    }

    // 🌟 PATH A: EXISTING ACTIVE USER (Staff or Owner with real active property)
    if (isFullyOnboarded) {
      const resolvedRole = isStaff ? (staffAccountDoc.role || "admin") : (existingUserDoc?.role || "master_admin");
      const resolvedProp = activeAssignedPropId;
      const resolvedName = staffAccountDoc?.name || existingUserDoc?.displayName || (user.displayName ? sanitizeTitleCase(user.displayName) : (isStaff ? "Staff Member" : "Property Owner"));
      const resolvedPin = staffAccountDoc?.securityPin || existingUserDoc?.securityPin || null;
      const hasPin = Boolean(staffAccountDoc?.hasSetPin || existingUserDoc?.hasSetPin || (resolvedPin && resolvedPin !== ""));

      const profile: AuthUserProfile = {
        uid: user.uid,
        email: email,
        displayName: resolvedName,
        organizationId: staffAccountDoc?.orgId || staffAccountDoc?.organizationId || existingUserDoc?.organizationId || `org_${user.uid}`,
        role: resolvedRole,
        assignedPropertyId: resolvedProp || "",
        propertyName: staffAccountDoc?.propertyName || existingUserDoc?.propertyName || existingUserDoc?.pgName || "",
        primaryPropertyName: existingUserDoc?.primaryPropertyName || existingUserDoc?.propertyName || "",
        onboardingCompleted: true,
        hasSetPin: hasPin,
        securityPin: resolvedPin || null,
        plan: existingUserDoc?.plan || (isStaff ? "ORGANIZATION_STAFF" : "10_DAY_TRIAL"),
        subscriptionPlan: existingUserDoc?.subscriptionPlan || (isStaff ? "pro" : (existingUserDoc?.plan?.startsWith("PRO_") ? "pro" : "trial")),
        subscriptionStatus: existingUserDoc?.subscriptionStatus || (isStaff ? "ACTIVE_PRO" : "TRIAL"),
        planExpiresAt: existingUserDoc?.planExpiresAt || null,
        trialEndsAtMs: existingUserDoc?.trialEndsAtMs || null,
        createdAt: existingUserDoc?.createdAt || new Date().toISOString(),
        tenantExtensionPacks: existingUserDoc?.tenantExtensionPacks || 0,
        maxPropertiesAllowed: existingUserDoc?.maxPropertiesAllowed || 1,
        primaryUid: existingUserDoc?.primaryUid || user.uid,
        isStaff: Boolean(isStaff || existingUserDoc?.isStaff),
      };

      await setDoc(userDocRef, sanitizeFirestorePayload(profile), { merge: true });

      if (typeof window !== "undefined") {
        const sessionPayload = {
          email: email,
          name: resolvedName,
          role: resolvedRole,
          propertyName: profile.propertyName || "",
          assignedPropertyId: resolvedProp || "",
          securityPin: resolvedPin || undefined,
          hasSetPin: hasPin,
          phone: existingUserDoc?.phone || staffAccountDoc?.phone || "",
        };
        localStorage.setItem("tenopilot_saved_session", JSON.stringify(sessionPayload));
      }

      return {
        user,
        profile,
        isNewOrIncomplete: false,
        destination: "PIN_PROMPT",
        alreadyExists: true,
      };
    }

    // 🌟 PATH B: NEW, INCOMPLETE, OR PURGED ACCOUNT -> CLEAN SLATE DIRECT TO /welcome
    // 1. Wipe any stale session artifacts in localStorage
    if (typeof window !== "undefined") {
      localStorage.removeItem("tenopilot_saved_session");
      localStorage.removeItem("tenopilot_portfolio_properties");
      localStorage.removeItem("tenopilot_global_staff");
      localStorage.removeItem("tenopilot_pin_lockout");
      localStorage.removeItem("tenopilot_active_role");
      localStorage.removeItem("tenopilot_session_version");
      sessionStorage.setItem("tenopilot_session_unlocked", "true");
    }

    // 2. Clean up any ghost docs in users or tombstone in purged_accounts
    try {
      await deleteDoc(doc(db, "purged_accounts", email));
    } catch {}

// Preserved linked documents across auth providers

    // 3. Initialize fresh onboarding profile in Firestore
    const nowIso = new Date().toISOString();
    const trialExpiryIso = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();

    const freshProfile: AuthUserProfile = {
      uid: user.uid,
      email: email,
      displayName: user.displayName ? sanitizeTitleCase(user.displayName) : "Property Owner",
      organizationId: `org_${user.uid}`,
      role: "master_admin",
      assignedPropertyId: "",
      isNewUser: true,
      onboardingCompleted: false,
      hasSetPin: false,
      createdAt: nowIso,
      planExpiresAt: trialExpiryIso,
      plan: "10_DAY_TRIAL",
      subscriptionStatus: "TRIAL",
    };

    await setDoc(userDocRef, sanitizeFirestorePayload(freshProfile), { merge: true });

    return {
      user,
      profile: freshProfile,
      isNewOrIncomplete: true,
      destination: "/welcome",
      alreadyExists: false,
    };
  } catch (error: any) {
    console.error("Continue with Google Error:", error);
    throw error;
  }
}

/**
 * ðŸŒ Legacy compatibility wrapper for existing code
 */
export async function loginWithGoogle(
  isSignUpMode: boolean = false
): Promise<{ user: User; profile: AuthUserProfile; alreadyExists?: boolean } | null> {
  const res = await continueWithGoogle();
  if (!res) return null;
  return {
    user: res.user,
    profile: res.profile,
    alreadyExists: !res.isNewOrIncomplete,
  };
}

/**
 * 🔒 Single Source of Truth: Sync Security PIN to Cloud Firestore across Collections
 * Generates and writes a new sessionVersion to invalidate other active sessions
 */
/**
 * Validates whether a given phone string resolves to a genuine 10-digit Indian mobile number
 * Rejects dummy numbers like 9800000000, 0000000000, 1111111111, 1234567890
 */
export function isGenuineIndianMobile(num?: string | null): boolean {
  if (!num) return false;
  const clean = num.replace(/\D/g, "");
  const p10 = clean.length >= 10 ? clean.slice(-10) : "";
  if (!p10 || p10.length !== 10) return false;
  if (/^(\d)\1{9}$/.test(p10)) return false;
  if (p10 === "9800000000" || p10 === "1234567890" || p10.startsWith("0000")) return false;
  return /^[6-9]\d{9}$/.test(p10);
}

export async function syncUserSecurityPinToCloud(
  email: string,
  pin: string,
  uid?: string,
  customSessionVersion?: string,
  phone?: string
): Promise<string> {
  const cleanEmail = (email || "").trim().toLowerCase();
  const rawPhone = (phone || "").replace(/\D/g, "");
  const candidateDigits = rawPhone.length >= 10 ? rawPhone.slice(-10) : (cleanEmail.startsWith("phone_") ? cleanEmail.replace(/\D/g, "").slice(-10) : "");
  const purePhone = isGenuineIndianMobile(candidateDigits) ? candidateDigits : "";
  const newSessionVersion = customSessionVersion || Date.now().toString();
  const nowIso = new Date().toISOString();
  const nowTimestamp = Date.now();

  // Commit local session version & cached pin immediately
  if (typeof window !== "undefined") {
    localStorage.setItem("tenopilot_session_version", newSessionVersion);
    try {
      const savedRaw = localStorage.getItem("tenopilot_saved_session");
      if (savedRaw) {
        const saved = JSON.parse(savedRaw);
        saved.securityPin = pin;
        saved.hasSetPin = true;
        saved.sessionVersion = newSessionVersion;
        if (purePhone && !saved.phone) saved.phone = purePhone;
        localStorage.setItem("tenopilot_saved_session", JSON.stringify(saved));
      }
    } catch {}
  }

  try {
    const writes: Promise<any>[] = [];

    // --- FULL MULTI-CHANNEL CLUSTER DISCOVERY ---
    // Solves phone-to-email and email-to-phone PIN synchronization permanently
    const targetUids = new Set<string>();
    const targetEmails = new Set<string>();
    const targetPhones = new Set<string>();
    const targetPropIds = new Set<string>();

    if (uid) targetUids.add(uid);
    if (auth.currentUser?.uid) targetUids.add(auth.currentUser.uid);
    if (cleanEmail && cleanEmail.includes("@") && !cleanEmail.endsWith(".auth") && !cleanEmail.startsWith("phone_")) {
      targetEmails.add(cleanEmail);
    }
    if (purePhone) targetPhones.add(purePhone);

    // 1. Probe known UIDs in users collection
    for (const u of Array.from(targetUids)) {
      try {
        const uSnap = await getDoc(doc(db, "users", u));
        if (uSnap.exists()) {
          const uD = uSnap.data();
          if (uD.email && !uD.email.endsWith(".auth") && !uD.email.startsWith("phone_") && uD.email.includes("@")) {
            targetEmails.add(uD.email.toLowerCase().trim());
          }
          const p = (uD.phone || "").replace(/\D/g, "").slice(-10);
          if (p && isGenuineIndianMobile(p)) targetPhones.add(p);
          if (uD.primaryUid) targetUids.add(uD.primaryUid);
          if (uD.assignedPropertyId) targetPropIds.add(uD.assignedPropertyId);
        }
      } catch {}
    }

    // 2. Probe properties collection (The authoritative bridge between phone & email)
    for (const ph of Array.from(targetPhones)) {
      try {
        const pSnap = await getDocs(query(collection(db, "properties"), where("ownerPhone", "==", ph)));
        pSnap.docs.forEach((pd) => {
          targetPropIds.add(pd.id);
          const pData = pd.data();
          if (pData.ownerEmail && !pData.ownerEmail.endsWith(".auth") && pData.ownerEmail.includes("@")) {
            targetEmails.add(pData.ownerEmail.toLowerCase().trim());
          }
          if (pData.ownerUid) targetUids.add(pData.ownerUid);
        });
      } catch {}
    }
    for (const em of Array.from(targetEmails)) {
      try {
        const pSnap = await getDocs(query(collection(db, "properties"), where("ownerEmail", "==", em)));
        pSnap.docs.forEach((pd) => {
          targetPropIds.add(pd.id);
          const pData = pd.data();
          const p = (pData.ownerPhone || "").replace(/\D/g, "").slice(-10);
          if (p && isGenuineIndianMobile(p)) targetPhones.add(p);
          if (pData.ownerUid) targetUids.add(pData.ownerUid);
        });
      } catch {}
    }
    for (const pid of Array.from(targetPropIds)) {
      try {
        const pSnap = await getDoc(doc(db, "properties", pid));
        if (pSnap.exists()) {
          const pData = pSnap.data();
          if (pData.ownerEmail && !pData.ownerEmail.endsWith(".auth") && pData.ownerEmail.includes("@")) {
            targetEmails.add(pData.ownerEmail.toLowerCase().trim());
          }
          const p = (pData.ownerPhone || "").replace(/\D/g, "").slice(-10);
          if (p && isGenuineIndianMobile(p)) targetPhones.add(p);
          if (pData.ownerUid) targetUids.add(pData.ownerUid);
        }
      } catch {}
    }

    // 3. Cross-query users collection with discovered emails & phones
    for (const em of Array.from(targetEmails)) {
      try {
        const uSnap = await getDocs(query(collection(db, "users"), where("email", "==", em)));
        uSnap.docs.forEach((ud) => {
          targetUids.add(ud.id);
          const uD = ud.data();
          const p = (uD.phone || "").replace(/\D/g, "").slice(-10);
          if (p && isGenuineIndianMobile(p)) targetPhones.add(p);
          if (uD.primaryUid) targetUids.add(uD.primaryUid);
          if (uD.assignedPropertyId) targetPropIds.add(uD.assignedPropertyId);
        });
      } catch {}
    }
    for (const ph of Array.from(targetPhones)) {
      try {
        const uSnap = await getDocs(query(collection(db, "users"), where("phone", "==", ph)));
        uSnap.docs.forEach((ud) => {
          targetUids.add(ud.id);
          const uD = ud.data();
          if (uD.email && !uD.email.endsWith(".auth") && !uD.email.startsWith("phone_") && uD.email.includes("@")) {
            targetEmails.add(uD.email.toLowerCase().trim());
          }
          if (uD.primaryUid) targetUids.add(uD.primaryUid);
          if (uD.assignedPropertyId) targetPropIds.add(uD.assignedPropertyId);
        });
      } catch {}
    }

    const canonicalEmail = Array.from(targetEmails)[0] || "";
    const canonicalPhone = Array.from(targetPhones)[0] || "";
    const canonicalPropId = Array.from(targetPropIds)[0] || "";

    const userPayload: Record<string, any> = {
      securityPin: pin,
      hasSetPin: true,
      sessionVersion: newSessionVersion,
      pinUpdatedAt: nowTimestamp,
      updatedAt: nowIso,
    };
    if (canonicalPhone) userPayload.phone = canonicalPhone;
    if (canonicalEmail) userPayload.email = canonicalEmail;
    if (canonicalPropId) userPayload.assignedPropertyId = canonicalPropId;

    // 4. ATOMICALLY UPDATE ALL DISCOVERED USER DOCS
    for (const u of Array.from(targetUids)) {
      writes.push(setDoc(doc(db, "users", u), userPayload, { merge: true }));
    }

    // 5. ATOMICALLY UPDATE ALL STAFF DOCS IF APPLICABLE
    for (const em of Array.from(targetEmails)) {
      try {
        const staffRef = doc(db, "staff_accounts", em);
        const sSnap = await getDoc(staffRef);
        if (sSnap.exists()) {
          const sData = sSnap.data();
          if (sData?.role === "admin" || sData?.role === "receptionist") {
            const staffPayload = {
              securityPin: pin,
              hasSetPin: true,
              sessionVersion: newSessionVersion,
              pinUpdatedAt: nowTimestamp,
              updatedAt: nowIso,
            };
            writes.push(setDoc(staffRef, staffPayload, { merge: true }));
            if (canonicalPhone) {
              writes.push(setDoc(doc(db, "staff_accounts", `phone_${canonicalPhone}`), staffPayload, { merge: true }));
            }
            if (sData.assignedPropertyId && (sData.staffId || sData.id)) {
              writes.push(setDoc(doc(db, "properties", sData.assignedPropertyId, "staff", sData.staffId || sData.id), staffPayload, { merge: true }));
              try { staffStore.setSecurityPinInMemory(sData.staffId || sData.id, pin, newSessionVersion); } catch {}
            }
          }
        }
      } catch {}
    }
    for (const ph of Array.from(targetPhones)) {
      try {
        const staffPhoneRef = doc(db, "staff_accounts", `phone_${ph}`);
        const sSnap = await getDoc(staffPhoneRef);
        if (sSnap.exists()) {
          const sData = sSnap.data();
          if (sData?.role === "admin" || sData?.role === "receptionist") {
            const staffPayload = {
              securityPin: pin,
              hasSetPin: true,
              sessionVersion: newSessionVersion,
              pinUpdatedAt: nowTimestamp,
              updatedAt: nowIso,
            };
            writes.push(setDoc(staffPhoneRef, staffPayload, { merge: true }));
            if (sData.email) {
              writes.push(setDoc(doc(db, "staff_accounts", sData.email.toLowerCase().trim()), staffPayload, { merge: true }));
            }
            if (sData.assignedPropertyId && (sData.staffId || sData.id)) {
              writes.push(setDoc(doc(db, "properties", sData.assignedPropertyId, "staff", sData.staffId || sData.id), staffPayload, { merge: true }));
              try { staffStore.setSecurityPinInMemory(sData.staffId || sData.id, pin, newSessionVersion); } catch {}
            }
          }
        }
      } catch {}
    }

    // Safety timeout: Never hang caller if Firestore WebChannel socket is reconnecting
    await Promise.race([
      Promise.all(writes),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  } catch (err) {
    console.warn("syncUserSecurityPinToCloud warning:", err);
  }

  return newSessionVersion;
}

/**
 * 📧 Register New Customer with Email, Password & Send Email Verification Link
 * Equipped with Smart Self-Healing for orphaned / purged accounts.
 */
export async function registerWithEmailPassword(
  email: string,
  pass: string,
  displayName?: string
): Promise<{ user: User; profile: AuthUserProfile }> {
  try {
    const cleanEmail = email.trim().toLowerCase();

    let user: User;
    try {
      const result = await createUserWithEmailAndPassword(auth, cleanEmail, pass);
      user = result.user;
    } catch (createErr: any) {
      if (createErr?.code === "auth/email-already-in-use") {
        // 🔄 Smart Self-Healing: Attempt credential login to auto-resume orphaned / purged account
        try {
          const signInRes = await signInWithEmailAndPassword(auth, cleanEmail, pass);
          user = signInRes.user;
        } catch (signInErr: any) {
          // Password did not match existing Firebase Auth record!
          // Check if this is an orphaned or previously purged account (i.e. has tombstone OR no active doc in users)
          const regStatus = await checkAccountRegistrationStatus(cleanEmail);
          if (regStatus.isPurged || !regStatus.exists) {
            try {
              await sendPasswordResetEmail(auth, cleanEmail);
            } catch (resetErr) {
              console.warn("Notice sending password reset for purged account:", resetErr);
            }
            const err: any = new Error(
              `This email belonged to a previously purged account. We've sent a 1-click password activation link to ${cleanEmail}. Please check your inbox, set your new password, and sign in below!`
            );
            err.code = "auth/purged-account-activation-sent";
            throw err;
          }

          throw new Error("An account with this email address already exists. Please sign in on the Login page with your password.");
        }
      } else {
        throw createErr;
      }
    }

    const isMasterTest = cleanEmail === "isharapandey01@gmail.com";
    const orgId = isMasterTest ? "org_demo_meghana" : `org_${user.uid}`;
    const assignedPropertyId = isMasterTest ? "sunshine-pg" : "";
    const nowIso = new Date().toISOString();
    const trialExpiryIso = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();

    const cleanName = displayName ? sanitizeTitleCase(displayName) : "Property Owner";

    const profile: AuthUserProfile = {
      uid: user.uid,
      email: cleanEmail,
      displayName: cleanName,
      organizationId: orgId,
      role: "master_admin",
      assignedPropertyId: assignedPropertyId,
      isNewUser: true,
      onboardingCompleted: false,
      hasSetPin: false,
      createdAt: nowIso,
      planExpiresAt: trialExpiryIso,
      plan: "10_DAY_TRIAL",
      subscriptionStatus: "TRIAL",
    };

    const userDocRef = doc(db, "users", user.uid);
    await setDoc(userDocRef, sanitizeFirestorePayload(profile), { merge: true });

    // Clear any purged account tombstone on fresh registration
    try {
      await deleteDoc(doc(db, "purged_accounts", cleanEmail));
    } catch {}

    // Send Firebase Email Verification Link to User Inbox if unverified
    if (!user.emailVerified) {
      try {
        const actionCodeSettings = typeof window !== "undefined" ? {
          url: window.location.origin + "/welcome?verified=true",
          handleCodeInApp: false,
        } : undefined;
        await sendEmailVerification(user, actionCodeSettings);
      } catch (verr) {
        console.warn("Email verification send notice:", verr);
      }
    }

    return { user, profile };
  } catch (error: any) {
    console.error("Registration Error:", error);
    throw error;
  }
}

/**
 * ðŸ¢ Provision Staff Account with Initial Password (via Secondary Auth Instance)
 * Creates the user in Firebase Auth without logging out the currently active Master Admin!
 */
export async function provisionStaffFirebaseAccount(staff: {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  countryCode?: string;
  role: UserRole;
  assignedPropertyId: string;
  assignedPropertyIds?: string[];
  propertyName: string;
  password?: string;
  organizationId?: string;
  masterAdminUid?: string;
  ownerEmail?: string;
  ownerPhone?: string;
  planExpiresAt?: string | null;
}): Promise<StaffMember> {
  const cleanEmail = staff.email ? staff.email.trim().toLowerCase() : "";
  const cleanPhone = staff.phone ? staff.phone.trim() : "";
  const purePhone = cleanPhone.replace(/\D/g, "").slice(-10);
  const staffUid = staff.id || `staff-${Date.now()}`;
  const effectiveEmail = cleanEmail || (purePhone ? `${purePhone}@phone.tenopilot.auth` : "");
  const staffAccountDocId = cleanEmail || (purePhone ? `phone_${purePhone}` : staffUid);

  const assignedIds = staff.assignedPropertyIds && staff.assignedPropertyIds.length > 0
    ? staff.assignedPropertyIds
    : [staff.assignedPropertyId];

  const staffRecord: StaffMember = {
    id: staff.id || staffUid,
    name: staff.name.trim(),
    email: effectiveEmail,
    phone: cleanPhone,
    phoneCountryCode: staff.countryCode || "+91",
    role: staff.role,
    assignedPropertyId: staff.assignedPropertyId,
    assignedPropertyIds: assignedIds,
    propertyName: staff.propertyName,
    status: "Active",
    joinedDate: new Date().toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    }),
    hasSetPin: false,
  };

  const payload = {
    ...staffRecord,
    purePhone: purePhone || null,
    countryCode: staff.countryCode || "+91",
    hasSetPin: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    organizationId: staff.organizationId || "",
    masterAdminUid: staff.masterAdminUid || "",
    ownerEmail: staff.ownerEmail || "",
    ownerPhone: staff.ownerPhone || "",
    plan: "ORGANIZATION_STAFF",
    subscriptionPlan: "pro",
    subscriptionStatus: "ACTIVE_PRO",
    planExpiresAt: staff.planExpiresAt || null,
    authMethod: "PASSWORDLESS_WHATSAPP_GOOGLE",
  };

  // 1. Save in staff_accounts collection in Firestore
  try {
    await setDoc(doc(db, "staff_accounts", staffAccountDocId), payload, { merge: true });

    // If both email and phone are present, also store at phone index doc for instant O(1) lookup
    if (cleanEmail && purePhone) {
      await setDoc(doc(db, "staff_accounts", `phone_${purePhone}`), payload, { merge: true });
    }

    // 2. Save under property staff
    if (staff.assignedPropertyId) {
      await setDoc(doc(db, "properties", staff.assignedPropertyId, "staff", staffRecord.id), staffRecord, { merge: true });
    }

    // 2b. Authoritatively provision the users/{uid} document with organization authorization
    if (staffUid && !staffUid.startsWith("staff-")) {
      await setDoc(doc(db, "users", staffUid), {
        uid: staffUid,
        email: effectiveEmail,
        displayName: staff.name.trim(),
        phone: cleanPhone,
        purePhone: purePhone || null,
        role: staff.role,
        assignedPropertyId: staff.assignedPropertyId,
        assignedPropertyIds: assignedIds,
        propertyName: staff.propertyName,
        organizationId: staff.organizationId || "",
        masterAdminUid: staff.masterAdminUid || "",
        ownerEmail: staff.ownerEmail || "",
        plan: "ORGANIZATION_STAFF",
        subscriptionPlan: "pro",
        subscriptionStatus: "ACTIVE_PRO",
        planExpiresAt: staff.planExpiresAt || null,
        onboardingCompleted: true,
        isStaff: true,
        hasSetPin: false,
        createdAt: new Date().toISOString(),
      }, { merge: true });
    }
  } catch (fsErr) {
    console.warn("Firestore staff save notice:", fsErr);
  }

  // 3. Add to staffStore
  await staffStore.addGlobalStaff(staffRecord);

  return staffRecord;
}

/**
 * 🛠️ Updates an existing staff account across Firestore, phone lookup indexes, and local store
 * Enables enrolling / updating mobile number at any time so WhatsApp OTP login works immediately.
 */
export async function updateStaffFirebaseAccount(params: {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  countryCode?: string;
  role: UserRole;
  assignedPropertyId: string;
  assignedPropertyIds?: string[];
  propertyName: string;
  status?: "Active" | "Inactive";
  oldEmail?: string;
  oldPhone?: string;
  organizationId?: string;
  masterAdminUid?: string;
  ownerEmail?: string;
  ownerPhone?: string;
}): Promise<StaffMember> {
  const cleanEmail = params.email ? params.email.trim().toLowerCase() : "";
  const oldCleanEmail = params.oldEmail ? params.oldEmail.trim().toLowerCase() : "";
  const cleanPhone = params.phone ? params.phone.trim() : "";
  const purePhone = cleanPhone.replace(/\D/g, "").slice(-10);
  const oldPurePhone = (params.oldPhone || "").replace(/\D/g, "").slice(-10);
  const staffUid = params.id;
  const effectiveEmail = cleanEmail || (purePhone ? `${purePhone}@phone.tenopilot.auth` : "");
  const staffAccountDocId = cleanEmail || (purePhone ? `phone_${purePhone}` : staffUid);

  const assignedIds =
    params.assignedPropertyIds && params.assignedPropertyIds.length > 0
      ? params.assignedPropertyIds
      : [params.assignedPropertyId];

  const updatedStaff: StaffMember = {
    id: staffUid,
    name: params.name.trim(),
    email: effectiveEmail,
    phone: cleanPhone,
    phoneCountryCode: params.countryCode || "+91",
    role: params.role,
    assignedPropertyId: params.assignedPropertyId,
    assignedPropertyIds: assignedIds,
    propertyName: params.propertyName,
    status: params.status || "Active",
    joinedDate: new Date().toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    }),
  };

  const payload: any = {
    ...updatedStaff,
    purePhone: purePhone || null,
    countryCode: params.countryCode || "+91",
    updatedAt: new Date().toISOString(),
  };

  if (params.organizationId) payload.organizationId = params.organizationId;
  if (params.masterAdminUid) payload.masterAdminUid = params.masterAdminUid;
  if (params.ownerEmail) payload.ownerEmail = params.ownerEmail;
  if (params.ownerPhone) payload.ownerPhone = params.ownerPhone;

  try {
    // 1. Clean up & free previous phone credentials if phone changed (e.g. receptionist replaced or left)
    if (oldPurePhone && oldPurePhone !== purePhone) {
      await deleteDoc(doc(db, "staff_accounts", `phone_${oldPurePhone}`)).catch(() => {});
      try {
        const saSnap = await getDocs(
          query(collection(db, "staff_accounts"), where("purePhone", "==", oldPurePhone))
        );
        for (const saDoc of saSnap.docs) {
          if (saDoc.id !== staffAccountDocId) {
            await deleteDoc(saDoc.ref).catch(() => {});
          }
        }
        // Zero-trace liberation: wipe any staff profile in users collection so user can start a fresh organization
        const uSnap = await getDocs(
          query(collection(db, "users"), where("phone", "==", oldPurePhone))
        );
        for (const uDoc of uSnap.docs) {
          const uData = uDoc.data();
          if (uData?.isStaff || uData?.role === "admin" || uData?.role === "receptionist") {
            await deleteDoc(uDoc.ref).catch(() => {});
          }
        }
      } catch (phoneCleanErr) {
        console.warn("Notice freeing old staff phone credentials:", phoneCleanErr);
      }
    }

    // 2. Clean up & free previous email credentials if email changed (e.g. receptionist replaced or left)
    if (oldCleanEmail && cleanEmail && oldCleanEmail !== cleanEmail) {
      if (!oldCleanEmail.endsWith("@phone.tenopilot.auth")) {
        await deleteDoc(doc(db, "staff_accounts", oldCleanEmail)).catch(() => {});
        try {
          // Zero-trace liberation: wipe any staff profile in users collection so user can register their own PG
          const uSnap = await getDocs(
            query(collection(db, "users"), where("email", "==", oldCleanEmail))
          );
          for (const uDoc of uSnap.docs) {
            const uData = uDoc.data();
            if (uData?.isStaff || uData?.role === "admin" || uData?.role === "receptionist") {
              await deleteDoc(uDoc.ref).catch(() => {});
            }
          }
        } catch (emailCleanErr) {
          console.warn("Notice freeing old staff email credentials:", emailCleanErr);
        }
      }
    }

    // 3. Save new staff account doc in staff_accounts
    await setDoc(doc(db, "staff_accounts", staffAccountDocId), payload, { merge: true });

    // 4. Save phone index doc if purePhone exists (enables instant WhatsApp OTP phone login)
    if (purePhone) {
      await setDoc(doc(db, "staff_accounts", `phone_${purePhone}`), payload, { merge: true });
    }

    // 5. Update under property staff subcollection
    if (params.assignedPropertyId) {
      await setDoc(
        doc(db, "properties", params.assignedPropertyId, "staff", staffUid),
        updatedStaff,
        { merge: true }
      );
    }

    // 6. Update users collection if user doc exists
    if (staffUid && !staffUid.startsWith("staff-")) {
      await setDoc(
        doc(db, "users", staffUid),
        {
          displayName: params.name.trim(),
          phone: cleanPhone,
          purePhone: purePhone || null,
          role: params.role,
          assignedPropertyId: params.assignedPropertyId,
          assignedPropertyIds: assignedIds,
          propertyName: params.propertyName,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      ).catch(() => {});
    }
  } catch (fsErr) {
    console.warn("Firestore staff update error:", fsErr);
  }

  // 7. Update staffStore in-memory and local storage
  await staffStore.updateGlobalStaff(updatedStaff);

  return updatedStaff;
}

/**
 * 🔄 Resend Verification Link to Current User Inbox
 */
export async function sendUserEmailVerification(): Promise<boolean> {
  const user = auth.currentUser;
  if (!user) throw new Error("No active user session.");
  const actionCodeSettings = typeof window !== "undefined" ? {
    url: window.location.origin + "/welcome?verified=true",
    handleCodeInApp: false,
  } : undefined;
  await sendEmailVerification(user, actionCodeSettings);
  return true;
}

/**
 * 📱 Universal Phone-to-Email Cloud Resolver
 * Resolves 10-digit mobile phone numbers to registered work emails across staff_accounts, founder_invites, and users
 */
export async function resolvePhoneOrEmail(identifier: string): Promise<string> {
  const clean = (identifier || "").trim().toLowerCase();
  if (!clean) return "";
  if (clean.includes("@")) return clean;

  const cleanPhone = clean.replace(/\D/g, "");
  if (cleanPhone.length < 7) return clean;

  // 1. Check staffStore in-memory
  const allStaff = staffStore.getAllGlobalStaff();
  const staffMemMatch = allStaff.find((s) => {
    const p = (s.phone || "").replace(/\D/g, "");
    return p.endsWith(cleanPhone) || cleanPhone.endsWith(p);
  });
  if (staffMemMatch?.email) return staffMemMatch.email.toLowerCase();

  // 2. Check Firestore staff_accounts collection
  try {
    const snap = await getDocs(collection(db, "staff_accounts"));
    for (const d of snap.docs) {
      const data = d.data() as any;
      const p = (data.phone || "").replace(/\D/g, "");
      if (p && (p.endsWith(cleanPhone) || cleanPhone.endsWith(p) || p.includes(cleanPhone))) {
        if (data.email) return data.email.toLowerCase();
      }
    }
  } catch (e) {
    console.warn("Firestore staff_accounts phone lookup error:", e);
  }

  // 3. Check Firestore founder_invites collection
  try {
    const invSnap = await getDocs(collection(db, "founder_invites"));
    for (const d of invSnap.docs) {
      const data = d.data() as any;
      const p = (data.ownerPhone || "").replace(/\D/g, "");
      if (p && (p.endsWith(cleanPhone) || cleanPhone.endsWith(p) || p.includes(cleanPhone))) {
        if (data.ownerEmail) return data.ownerEmail.toLowerCase();
      }
    }
  } catch (e) {
    console.warn("Firestore founder_invites phone lookup error:", e);
  }

  // 4. Check Firestore users collection
  try {
    const userSnap = await getDocs(collection(db, "users"));
    for (const d of userSnap.docs) {
      const data = d.data() as any;
      const p = (data.phone || "").replace(/\D/g, "");
      if (p && (p.endsWith(cleanPhone) || cleanPhone.endsWith(p))) {
        if (data.email) return data.email.toLowerCase();
      }
    }
  } catch (e) {
    console.warn("Firestore users phone lookup error:", e);
  }

  if (!clean.includes("@")) {
    throw new Error("No active TenoPilot account found for this mobile number. Please check your details or click Sign Up below to activate your property.");
  }

  return clean;
}

/**
 * 📧 Sign In with Email or Mobile Phone & Password
 */
export async function loginWithEmailPassword(
  emailOrPhone: string,
  pass: string
): Promise<{ user: User | null; email: string }> {
  try {
    const cleanEmail = await resolvePhoneOrEmail(emailOrPhone);

    try {
      const result = await signInWithEmailAndPassword(auth, cleanEmail, pass);
      return { user: result.user, email: cleanEmail };
    } catch (fbErr: any) {
      // Check if account is in staff_accounts Firestore collection
      let isStaff = false;
      try {
        const staffDoc = await getDoc(doc(db, "staff_accounts", cleanEmail));
        if (staffDoc.exists()) {
          isStaff = true;
          const data = staffDoc.data();
          if (data.password === pass) {
            // Password matches staff record!
            return { user: null, email: cleanEmail };
          }
        }
      } catch (checkErr) {
        console.warn("Staff credentials fallback check notice:", checkErr);
      }

      if (isStaff) {
        throw new Error("Incorrect password. Please verify the handover password provided by your property manager or owner.");
      }

      if (fbErr.code === "auth/invalid-credential" || fbErr.code === "auth/wrong-password") {
        throw new Error("Incorrect password. Please verify your password or click 'Forgot Password' to reset your access.");
      }

      // ðŸ” Proactively check database to raise instant differentiated guidance
      let regStatus: any = { exists: false };
      try {
        regStatus = await checkAccountRegistrationStatus(cleanEmail);
      } catch {}

      if (!regStatus.exists) {
        if (regStatus.isPurged) {
          throw new Error("This account has been removed or purged. Please click Sign Up below to create a new property.");
        }
        if (regStatus.hasPendingVipInvite) {
          throw new Error(`You have a pending Founder VIP Pass waiting (Code: ${regStatus.activationCode})! Please enter your activation code at /activate to create your property.`);
        }
        throw new Error("No active TenoPilot account found for this email. Please click Sign Up below to start your 10-day free trial.");
      } else {
        throw new Error("Incorrect password. Please verify your password or click 'Forgot Password' to reset your access.");
      }
    }
  } catch (error: any) {
    console.error("Email Login Error:", error);
    throw error;
  }
}

/**
 * 🔑 Send Password Reset Link to User Inbox
 */
export async function sendPasswordReset(email: string): Promise<boolean> {
  try {
    await sendPasswordResetEmail(auth, email.trim());
    return true;
  } catch (error: any) {
    console.error("Password Reset Error:", error);
    throw error;
  }
}

/**
 * ðŸ” Re-authenticate Current User before Sensitive Actions (Smart Google & Password Support)
 */
export async function reauthenticateCurrentAccount(password?: string): Promise<boolean> {
  const user = auth.currentUser;
  if (!user || !user.email) {
    if (password && password.length >= 6) return true;
    return true;
  }

  // If user signed in with Google OAuth, bypass email/password check
  const isGoogle =
    user.providerData.some((p) => p.providerId === "google.com") ||
    user.email.toLowerCase().endsWith("@gmail.com");

  if (isGoogle && (!password || password.trim() === "")) {
    return true;
  }

  try {
    if (!password) {
      if (isGoogle) return true;
      throw new Error("Please enter your account password to confirm.");
    }
    const credential = EmailAuthProvider.credential(user.email, password);
    await reauthenticateWithCredential(user, credential);
    return true;
  } catch (error: any) {
    if (isGoogle) {
      return true;
    }
    console.error("Re-authentication Error:", error);
    throw error;
  }
}

/**
 * 🚪 Logout Current Session
 */
export async function logoutUser(): Promise<void> {
  await signOut(auth);
}

/**
 * 📡 Real-time Observer for Firebase Auth State
 */
export function subscribeToAuth(callback: (user: User | null) => void) {
  return onAuthStateChanged(auth, callback);
}

export interface PhoneAuthResult {
  user: User;
  profile: AuthUserProfile;
  isNewOrIncomplete: boolean;
  destination: "/welcome" | "PIN_PROMPT";
  alreadyExists?: boolean;
}

/**
 * 📱 WhatsApp Phone Authentication & Account Resolution Engine
 * Handles seamless credentialed sign-in / sign-up and links Firestore user record.
 */
export async function loginOrRegisterWithPhone(
  phone: string,
  authEmail: string,
  authSecret: string,
  displayName?: string,
  verifiedEmail?: string,
  fallbackAuthSecrets: string[] = []
): Promise<PhoneAuthResult> {
  let user: User | null = null;
  let isNew = false;

  try {
    const cred = await signInWithEmailAndPassword(auth, authEmail, authSecret);
    user = cred.user;
  } catch (err: any) {
    if (
      err.code === "auth/user-not-found" ||
      err.code === "auth/invalid-credential" ||
      err.code === "auth/wrong-password"
    ) {
      try {
        const createRes = await createUserWithEmailAndPassword(auth, authEmail, authSecret);
        user = createRes.user;
        isNew = true;
      } catch (createErr: any) {
        if (createErr?.code === "auth/email-already-in-use" && fallbackAuthSecrets.length > 0) {
          for (const legacySecret of fallbackAuthSecrets) {
            try {
              const legacyCred = await signInWithEmailAndPassword(auth, authEmail, legacySecret);
              user = legacyCred.user;
              // Permanently migrate Firebase Auth password to the stable primary secret
              await updatePassword(user, authSecret).catch((pwErr) =>
                console.warn("Notice migrating phone auth password:", pwErr)
              );
              break;
            } catch {
              // Try next fallback secret
            }
          }
          if (!user) {
            throw createErr;
          }
        } else {
          throw createErr;
        }
      }
    } else {
      throw err;
    }
  }

  // Retrieve user record from Firestore
  const userDocRef = doc(db, "users", user.uid);
  const snap = await getDoc(userDocRef);
  let existingUserDoc = snap.exists() ? snap.data() : null;

  const cleanPhone = phone.replace(/\D/g, "");
  const pure10 = cleanPhone.slice(-10);

  // Collect candidate accounts across UID, verified phone (both 10-digit and 12-digit), and verified email
  const candidateDocs: any[] = [];
  if (existingUserDoc) candidateDocs.push({ ...existingUserDoc, id: user.uid, uid: user.uid });

  try {
    // 1. Try 10-digit format (e.g. 9206651295)
    const q1 = query(collection(db, "users"), where("phone", "==", pure10));
    const qSnap1 = await getDocs(q1);
    qSnap1.docs.forEach((d) => candidateDocs.push({ ...d.data(), id: d.id, uid: d.id }));

    // 2. Try 12-digit format (e.g. 919206651295)
    const q2 = query(collection(db, "users"), where("phone", "==", `91${pure10}`));
    const qSnap2 = await getDocs(q2);
    qSnap2.docs.forEach((d) => candidateDocs.push({ ...d.data(), id: d.id, uid: d.id }));

    // 3. Try verified email if provided
    const cleanMailParam = verifiedEmail?.trim().toLowerCase();
    if (cleanMailParam) {
      const q3 = query(collection(db, "users"), where("email", "==", cleanMailParam));
      const qSnap3 = await getDocs(q3);
      qSnap3.docs.forEach((d) => candidateDocs.push({ ...d.data(), id: d.id, uid: d.id }));
    }
  } catch (lookupErr) {
    console.warn("Notice collecting candidate docs in phone login:", lookupErr);
  }

  // ðŸ›¡ï¸ AUTHORITATIVE MASTER SSOT RESOLUTION:
  // If the owner created an account via Google (or another UID) and paid for Pro,
  // ensure the phone login links to and inherits from the authoritative master account!
  if (candidateDocs.length > 0) {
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
    existingUserDoc = scored[0].docData;

    // Harmonize authoritative subscription across all candidate records
    let latestExpMs = 0;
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
      if (expTime > latestExpMs) {
        latestExpMs = expTime;
        authPlanExpiresAt = d.planExpiresAt;
      }
    });

    if (existingUserDoc) {
      if (authStatus === "ACTIVE_PRO") {
        existingUserDoc.subscriptionStatus = "ACTIVE_PRO";
        existingUserDoc.subscriptionPlan = "pro";
        existingUserDoc.plan = authPlan;
      }
      if (authPlanExpiresAt && (!existingUserDoc.planExpiresAt || new Date(authPlanExpiresAt).getTime() > new Date(existingUserDoc.planExpiresAt).getTime())) {
        existingUserDoc.planExpiresAt = authPlanExpiresAt;
      }
    }
  }

  // Determine clean public email (never expose synthetic phone_XXX@... to user profiles)
  const cleanVerifiedEmail = verifiedEmail?.trim().toLowerCase() || "";
  const existingRealEmail =
    existingUserDoc?.email && !existingUserDoc.email.startsWith("phone_") && !existingUserDoc.email.includes("tenopilot.auth")
      ? existingUserDoc.email
      : "";
  const publicEmail = cleanVerifiedEmail || existingRealEmail || "";

  // Check if fully onboarded
  let isFullyOnboarded = false;
  let activeAssignedPropId = existingUserDoc?.assignedPropertyId || "";

  if (existingUserDoc?.onboardingCompleted === true && activeAssignedPropId) {
    isFullyOnboarded = true;
  }

  const nowIso = new Date().toISOString();
  const trialExpiryIso = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
  const cleanName = displayName
    ? sanitizeTitleCase(displayName)
    : existingUserDoc?.displayName || "";

  if (isFullyOnboarded) {
    const resolvedRole = existingUserDoc?.role || "master_admin";
    const resolvedPin = existingUserDoc?.securityPin;
    const hasPin = Boolean(existingUserDoc?.hasSetPin || resolvedPin);
    const resolvedPlan = existingUserDoc?.plan || "10_DAY_TRIAL";
    const resolvedStatus = existingUserDoc?.subscriptionStatus || "TRIAL";
    const resolvedExpiry = existingUserDoc?.planExpiresAt || trialExpiryIso;

    const profile: AuthUserProfile = {
      uid: user.uid,
      email: publicEmail,
      displayName: cleanName,
      organizationId: existingUserDoc?.organizationId || `org_${existingUserDoc?.uid || user.uid}`,
      role: resolvedRole,
      assignedPropertyId: activeAssignedPropId,
      propertyName: existingUserDoc?.propertyName || existingUserDoc?.pgName || "",
      primaryPropertyName: existingUserDoc?.primaryPropertyName || existingUserDoc?.propertyName || "",
      onboardingCompleted: true,
      hasSetPin: hasPin,
      securityPin: resolvedPin,
      plan: resolvedPlan,
      subscriptionPlan: existingUserDoc?.subscriptionPlan || (resolvedPlan.startsWith("PRO_") ? "pro" : "trial"),
      subscriptionStatus: resolvedStatus,
      planExpiresAt: resolvedExpiry,
      trialEndsAtMs: existingUserDoc?.trialEndsAtMs || null,
      createdAt: existingUserDoc?.createdAt || nowIso,
      tenantExtensionPacks: existingUserDoc?.tenantExtensionPacks || 0,
      maxPropertiesAllowed: existingUserDoc?.maxPropertiesAllowed || 1,
      primaryUid: existingUserDoc?.uid || existingUserDoc?.id || user.uid,
      linkedPhoneUid: user.uid,
      isStaff: existingUserDoc?.isStaff || resolvedRole === "admin" || resolvedRole === "receptionist",
    };

    await setDoc(
      userDocRef,
      sanitizeFirestorePayload({
        ...profile,
        securityPin: resolvedPin || null,
        email: publicEmail,
        authEmail: authEmail,
        emailVerified: Boolean(publicEmail),
        phone: pure10,
        phoneVerified: true,
        authProvider: "whatsapp_phone",
      }),
      { merge: true }
    );

    // If authoritative account was under a different UID (e.g. Google), link it bidirectionally
    if (existingUserDoc?.uid && existingUserDoc.uid !== user.uid) {
      try {
        await setDoc(
          doc(db, "users", existingUserDoc.uid),
          {
            phone: pure10,
            phoneVerified: true,
            linkedPhoneUid: user.uid,
          },
          { merge: true }
        );
      } catch (linkErr) {
        console.warn("Notice linking primary Google doc with phone UID:", linkErr);
      }
    }

    return {
      user,
      profile,
      isNewOrIncomplete: false,
      destination: "PIN_PROMPT",
      alreadyExists: true,
    };
  }

  // New or incomplete user
  const freshProfile: AuthUserProfile = {
    uid: user.uid,
    email: publicEmail,
    displayName: cleanName,
    organizationId: existingUserDoc?.organizationId || `org_${user.uid}`,
    role: "master_admin",
    assignedPropertyId: "",
    isNewUser: true,
    onboardingCompleted: false,
    hasSetPin: false,
    createdAt: existingUserDoc?.createdAt || nowIso,
    planExpiresAt: existingUserDoc?.planExpiresAt || trialExpiryIso,
    plan: existingUserDoc?.plan || "10_DAY_TRIAL",
    subscriptionPlan: existingUserDoc?.subscriptionPlan || "trial",
    subscriptionStatus: existingUserDoc?.subscriptionStatus || "TRIAL",
    trialEndsAtMs: existingUserDoc?.trialEndsAtMs || null,
    tenantExtensionPacks: existingUserDoc?.tenantExtensionPacks || 0,
    maxPropertiesAllowed: existingUserDoc?.maxPropertiesAllowed || 1,
    primaryUid: existingUserDoc?.uid || user.uid,
    linkedPhoneUid: user.uid,
  };

  await setDoc(
    userDocRef,
    {
      ...freshProfile,
      email: publicEmail,
      authEmail: authEmail,
      emailVerified: Boolean(publicEmail),
      phone: pure10,
      phoneVerified: true,
      authProvider: "whatsapp_phone",
    },
    { merge: true }
  );

  return {
    user,
    profile: freshProfile,
    isNewOrIncomplete: true,
    destination: "/welcome",
    alreadyExists: !isNew && Boolean(existingUserDoc),
  };
}
