// Medicine names that the speech model is nudged towards (Saaras v4 "keyterms",
// at most 50). These are generics commonly prescribed in Indian outpatient clinics.
// The list only biases recognition between similar-sounding words; it cannot make
// the model hear a medicine that was not said. Edit it to suit a clinic's practice.

export const MEDICINE_KEYTERMS: string[] = [
  "paracetamol", "ibuprofen", "diclofenac", "aceclofenac", "tramadol",
  "azithromycin", "amoxicillin", "amoxicillin clavulanate", "cefixime", "ciprofloxacin",
  "ofloxacin", "doxycycline", "metronidazole", "albendazole", "fluconazole",
  "pantoprazole", "omeprazole", "rabeprazole", "ranitidine", "domperidone",
  "ondansetron", "cetirizine", "levocetirizine", "montelukast", "salbutamol",
  "prednisolone", "metformin", "glimepiride", "sitagliptin", "insulin",
  "amlodipine", "telmisartan", "losartan", "enalapril", "atenolol",
  "metoprolol", "atorvastatin", "rosuvastatin", "aspirin", "clopidogrel",
  "levothyroxine", "methylcobalamin", "calcium", "vitamin D3", "iron folic acid",
  "gabapentin", "amitriptyline", "escitalopram", "clonazepam", "ORS",
];
