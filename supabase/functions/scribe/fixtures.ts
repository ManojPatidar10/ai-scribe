// Scripted consultations used by the built-in self test. Each one is spoken by
// two synthetic voices (text-to-speech), sent through the real transcription and
// note-writing pipeline, and the result is checked against `expect`: every item
// lists words of which at least one must appear in the generated note or summary.
// No real patient audio is ever used for testing.

export interface FixtureTurn {
  speaker: "doctor" | "patient";
  text: string;
}

export interface Fixture {
  name: string;
  language: string;
  description: string;
  turns: FixtureTurn[];
  expect: { label: string; anyOf: string[] }[];
}

export const FIXTURES: Record<string, Fixture> = {
  "hi-IN": {
    name: "hi-throat-infection",
    language: "hi-IN",
    description: "Hindi: fever and sore throat in a patient with diabetes",
    turns: [
      { speaker: "doctor", text: "नमस्ते, बैठिए। बताइए क्या तकलीफ़ है?" },
      { speaker: "patient", text: "डॉक्टर साहब, तीन दिन से बुखार आ रहा है और गले में बहुत दर्द है। खांसी भी है।" },
      { speaker: "doctor", text: "बुखार कितना रहता है? और कोई दवा ली है?" },
      { speaker: "patient", text: "एक सौ एक, एक सौ दो तक जाता है। कल रात एक पैरासिटामोल ली थी। मुझे शुगर भी है, मेटफॉर्मिन लेती हूँ।" },
      { speaker: "doctor", text: "ठीक है। गला लाल है और टॉन्सिल सूजे हुए हैं। यह गले का इन्फेक्शन है। मैं एज़िथ्रोमाइसिन पाँच सौ मिलीग्राम लिख रहा हूँ, दिन में एक बार, तीन दिन तक। बुखार के लिए पैरासिटामोल छह सौ पचास, दिन में तीन बार, खाने के बाद।" },
      { speaker: "doctor", text: "गुनगुने पानी से गरारे कीजिए और ठंडा पानी मत पीजिए। तीन दिन में आराम न हो या साँस लेने में तकलीफ़ हो तो तुरंत आइए।" },
      { speaker: "patient", text: "ठीक है डॉक्टर साहब, धन्यवाद।" },
    ],
    expect: [
      { label: "fever for 3 days", anyOf: ["3 day", "three day", "3-day"] },
      { label: "sore throat", anyOf: ["throat"] },
      { label: "cough", anyOf: ["cough"] },
      { label: "takes metformin / diabetes", anyOf: ["metformin", "diabet"] },
      { label: "azithromycin prescribed", anyOf: ["azithromycin"] },
      { label: "azithromycin dose 500", anyOf: ["500"] },
      { label: "paracetamol prescribed", anyOf: ["paracetamol"] },
      { label: "paracetamol dose 650", anyOf: ["650"] },
      { label: "warm water gargles", anyOf: ["gargl"] },
      { label: "avoid cold water", anyOf: ["cold"] },
      { label: "return if breathing difficulty", anyOf: ["breath"] },
    ],
  },
  "ta-IN": {
    name: "ta-acidity",
    language: "ta-IN",
    description: "Tamil: stomach pain caused by daily painkillers",
    turns: [
      { speaker: "doctor", text: "வணக்கம், உட்காருங்க. என்ன பிரச்சனை?" },
      { speaker: "patient", text: "டாக்டர், ஒரு வாரமா வயிற்று வலி இருக்கு. சாப்பிட்ட பிறகு நெஞ்சு எரிச்சலும் இருக்கு." },
      { speaker: "doctor", text: "வாந்தி இருக்கா? ஏதாவது மாத்திரை சாப்பிடுறீங்களா?" },
      { speaker: "patient", text: "வாந்தி இல்ல. முட்டி வலிக்கு தினமும் வலி மாத்திரை சாப்பிடுறேன்." },
      { speaker: "doctor", text: "சரி. வலி மாத்திரையால அசிடிட்டி வந்திருக்கு. பான்டோப்ரசோல் நாற்பது மில்லிகிராம், காலையில சாப்பாட்டுக்கு முன்னாடி ஒரு மாத்திரை, இரண்டு வாரம் சாப்பிடுங்க." },
      { speaker: "doctor", text: "காரமான உணவு, டீ, காபி குறைச்சுக்கோங்க. வலி மாத்திரையை நிறுத்துங்க. கருப்பா மலம் போனா உடனே வாங்க. இரண்டு வாரம் கழிச்சு மறுபடியும் வாங்க." },
      { speaker: "patient", text: "சரி டாக்டர், நன்றி." },
    ],
    expect: [
      { label: "stomach / abdominal pain", anyOf: ["stomach", "abdom", "epigastr"] },
      { label: "for one week", anyOf: ["week", "7 day"] },
      { label: "heartburn / burning", anyOf: ["burn", "acid"] },
      { label: "daily painkiller for knee pain", anyOf: ["painkiller", "pain killer", "analges", "nsaid", "pain tablet", "pain medic", "pain relie"] },
      { label: "pantoprazole prescribed", anyOf: ["pantoprazole"] },
      { label: "dose 40 mg", anyOf: ["40"] },
      { label: "before breakfast / food", anyOf: ["before"] },
      { label: "for two weeks", anyOf: ["2 week", "two week", "14 day"] },
      { label: "avoid spicy food", anyOf: ["spic"] },
      { label: "return if black stools", anyOf: ["black"] },
    ],
  },
  "en-IN": {
    name: "en-hypertension",
    language: "en-IN",
    description: "English: blood pressure follow-up",
    turns: [
      { speaker: "doctor", text: "Good morning. How have you been since the last visit?" },
      { speaker: "patient", text: "Doctor, I get a headache most mornings, and I feel giddy when I stand up quickly. This has been going on for about ten days." },
      { speaker: "doctor", text: "Are you taking the amlodipine regularly?" },
      { speaker: "patient", text: "I missed it for a week because the tablets got over." },
      { speaker: "doctor", text: "Your blood pressure today is 160 over 100. Please restart amlodipine 5 milligrams, one tablet every morning. Reduce salt and walk for thirty minutes daily. Get a kidney function test and an ECG done, and come back after two weeks with the reports." },
      { speaker: "patient", text: "Okay doctor, thank you." },
    ],
    expect: [
      { label: "headache", anyOf: ["headache"] },
      { label: "giddiness on standing", anyOf: ["gidd", "dizz"] },
      { label: "about 10 days", anyOf: ["10 day", "ten day"] },
      { label: "missed amlodipine for a week", anyOf: ["missed", "stopped", "ran out", "non-adher", "not tak"] },
      { label: "blood pressure 160/100", anyOf: ["160"] },
      { label: "amlodipine 5 mg", anyOf: ["amlodipine"] },
      { label: "reduce salt", anyOf: ["salt"] },
      { label: "kidney function test", anyOf: ["kidney", "renal", "kft", "rft"] },
      { label: "ECG", anyOf: ["ecg", "electrocardio"] },
      { label: "review in two weeks", anyOf: ["2 week", "two week", "14 day"] },
    ],
  },
};

/** Check generated output against a fixture's expectations. */
export function checkFixture(fixture: Fixture, output: unknown): { label: string; pass: boolean }[] {
  const haystack = JSON.stringify(output ?? "").toLowerCase();
  return fixture.expect.map((e) => ({
    label: e.label,
    pass: e.anyOf.some((w) => haystack.includes(w.toLowerCase())),
  }));
}
