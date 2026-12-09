// Where the app finds its backend. This address is public by design: the backend
// itself checks the clinic access code on every request, and no keys live in the browser.
// Tests point the app at a local mock by setting window.__SCRIBE_API_BASE__ first.
export const API_BASE =
  (typeof window !== "undefined" && window.__SCRIBE_API_BASE__) ||
  "https://tqrzsbzvcqfmpoyqnhlp.supabase.co/functions/v1/scribe";

export const APP_VERSION = "1.0.0";
