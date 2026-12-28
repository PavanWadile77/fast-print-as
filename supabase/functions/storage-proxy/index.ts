import { createClient } from "https://esm.sh/@supabase/supabase-js@2.120.1";
import { createRemoteJWKSet, jwtVerify } from "https://esm.sh/jose@5.9.6";
import {
  BUCKET_NAME,
  HttpError,
  buildCorsHeaders,
  createRateLimiter,
  handleStorageProxyRequest
} from "./logic.mjs";

const FIREBASE_PROJECT_ID = Deno.env.get("FIREBASE_PROJECT_ID") || "fastprint-app-2026";
const FIRESTORE_BASE_URL =
  Deno.env.get("FIREBASE_FIRESTORE_BASE_URL") ||
  `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents`;
const STORAGE_BUCKET = Deno.env.get("SUPABASE_STORAGE_BUCKET") || BUCKET_NAME;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const HMAC_SECRET = Deno.env.get("FASTPRINT_HMAC_SECRET") || SUPABASE_SERVICE_ROLE_KEY;
const ALLOWED_ORIGINS = (
  Deno.env.get("ALLOWED_ORIGINS") ||
  "https://fast-print-shop.web.app,https://fast-print-shop.firebaseapp.com,https://fastprint-app-2026.web.app,https://fastprint-app-2026.firebaseapp.com"
)
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);

const JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com")
);

const rateLimiter = createRateLimiter();

let cachedSupabase = null;
function getSupabaseAdmin() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new HttpError(500, "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY on Edge Function.", "server_misconfigured");
  }
  if (!cachedSupabase) {
    cachedSupabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
  }
  return cachedSupabase;
}

async function verifyFirebaseIdToken(idToken) {
  try {
    const { payload } = await jwtVerify(idToken, JWKS, {
      issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
      audience: FIREBASE_PROJECT_ID,
      algorithms: ["RS256"]
    });
    const uid = typeof payload.sub === "string" ? payload.sub : "";
    if (!uid || uid.length > 128) {
      throw new Error("Missing subject claim");
    }
    if (typeof payload.auth_time === "number" && payload.auth_time > Math.floor(Date.now() / 1000) + 300) {
      throw new Error("Invalid auth_time");
    }
    return { uid, email: typeof payload.email === "string" ? payload.email : "" };
  } catch (err) {
    throw new HttpError(401, `Invalid or expired Firebase ID token: ${err?.message || "unauthorized"}`, "invalid_firebase_token");
  }
}

Deno.serve(async req => {
  const origin = req.headers.get("origin") || "";
  const corsHeaders = buildCorsHeaders(origin, ALLOWED_ORIGINS);

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  try {
    if (!HMAC_SECRET) {
      throw new HttpError(500, "HMAC signing secret is not configured.", "server_misconfigured");
    }
    const bodyJson = req.method === "POST" ? await req.json().catch(() => null) : null;
    if (req.method === "POST" && (!bodyJson || typeof bodyJson !== "object")) {
      throw new HttpError(400, "Expected JSON request body.", "invalid_json");
    }

    const clientIp =
      req.headers.get("cf-connecting-ip") ||
      (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
      "unknown";

    const result = await handleStorageProxyRequest({
      method: req.method,
      headers: req.headers,
      bodyJson,
      clientIp,
      config: {
        bucket: STORAGE_BUCKET,
        firestoreBaseUrl: FIRESTORE_BASE_URL,
        hmacSecret: HMAC_SECRET
      },
      storageClient: getSupabaseAdmin().storage,
      verifyFirebaseToken: verifyFirebaseIdToken,
      rateLimiter
    });

    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    const code = err instanceof HttpError ? err.code : "internal_error";
    const message = err?.message || "Storage proxy error.";
    return new Response(JSON.stringify({ error: message, code }), {
      status,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
});
