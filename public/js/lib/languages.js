// The 22 scheduled Indian languages plus English. Keep identical to
// supabase/functions/scribe/languages.ts (tests/unit/languages.test.mjs enforces it).

export const LANGUAGES = [
  { code: "hi-IN", name: "Hindi", native: "हिन्दी", tts: true },
  { code: "bn-IN", name: "Bengali", native: "বাংলা", tts: true },
  { code: "ta-IN", name: "Tamil", native: "தமிழ்", tts: true },
  { code: "te-IN", name: "Telugu", native: "తెలుగు", tts: true },
  { code: "mr-IN", name: "Marathi", native: "मराठी", tts: true },
  { code: "gu-IN", name: "Gujarati", native: "ગુજરાતી", tts: true },
  { code: "kn-IN", name: "Kannada", native: "ಕನ್ನಡ", tts: true },
  { code: "ml-IN", name: "Malayalam", native: "മലയാളം", tts: true },
  { code: "pa-IN", name: "Punjabi", native: "ਪੰਜਾਬੀ", tts: true },
  { code: "od-IN", name: "Odia", native: "ଓଡ଼ିଆ", tts: true },
  { code: "as-IN", name: "Assamese", native: "অসমীয়া", tts: false },
  { code: "ur-IN", name: "Urdu", native: "اردو", tts: false, rtl: true },
  { code: "ne-IN", name: "Nepali", native: "नेपाली", tts: false },
  { code: "kok-IN", name: "Konkani", native: "कोंकणी", tts: false },
  { code: "ks-IN", name: "Kashmiri", native: "کٲشُر", tts: false, rtl: true },
  { code: "sd-IN", name: "Sindhi", native: "سنڌي", tts: false, rtl: true },
  { code: "sa-IN", name: "Sanskrit", native: "संस्कृतम्", tts: false },
  { code: "sat-IN", name: "Santali", native: "संताली", tts: false },
  { code: "mni-IN", name: "Manipuri", native: "মৈতৈলোন্", tts: false },
  { code: "brx-IN", name: "Bodo", native: "बड़ो", tts: false },
  { code: "mai-IN", name: "Maithili", native: "मैथिली", tts: false },
  { code: "doi-IN", name: "Dogri", native: "डोगरी", tts: false },
  { code: "en-IN", name: "English", native: "English", tts: true },
];

const BY_CODE = new Map(LANGUAGES.map((l) => [l.code, l]));

export function getLanguage(code) {
  return BY_CODE.get(code);
}

/** "हिन्दी (Hindi)" style label; plain "English" for English. */
export function languageLabel(code) {
  const l = BY_CODE.get(code);
  if (!l) return code === "unknown" ? "Detect automatically" : code || "";
  return l.native === l.name ? l.name : `${l.native} (${l.name})`;
}
