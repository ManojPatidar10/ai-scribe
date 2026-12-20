// "Continue with Google". The browser leaves for the sign-in service and Google, and comes
// back to /physio/ with a one-time code in the address. The code is useless without the
// secret kept here in the tab (PKCE), and the backend exchanges the two for a session, so
// no session ever appears in an address.

const KEY = "physio.google";
const MAX_AWAY_MS = 10 * 60_000;

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** The challenge that goes to the sign-in service for a secret: its SHA-256, base64url. */
export async function challengeFor(verifier) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

/**
 * Leaves for Google. `context` comes back with the return: { mode: "signin" | "connect",
 * invite_token?, invite_code?, clinic_name? }.
 */
export async function startGoogle(authorizeUrl, context) {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(64)));
  sessionStorage.setItem(KEY, JSON.stringify({ ...context, verifier, at: Date.now() }));
  const url = new URL(authorizeUrl);
  url.searchParams.set("provider", "google");
  url.searchParams.set("redirect_to", location.origin + "/physio/");
  url.searchParams.set("code_challenge", await challengeFor(verifier));
  url.searchParams.set("code_challenge_method", "s256");
  location.assign(url);
}

/**
 * Call once when the app opens. Answers null when this is not a return from Google;
 * otherwise { code, error, pending } and the address is cleaned of the code.
 */
export function takeGoogleReturn() {
  const params = new URLSearchParams(location.search);
  const code = params.get("code");
  const error = params.get("error_description") || params.get("error");
  if (!code && !error) return null;
  let pending = null;
  try {
    pending = JSON.parse(sessionStorage.getItem(KEY) || "null");
    sessionStorage.removeItem(KEY);
  } catch (_) {
    pending = null;
  }
  history.replaceState(null, "", location.pathname + location.hash);
  if (pending && !(Date.now() - Number(pending.at) < MAX_AWAY_MS)) pending = null;
  return { code, error, pending };
}
