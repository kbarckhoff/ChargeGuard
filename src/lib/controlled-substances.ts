// ─── Controlled-substance attribute (DEA schedules II to V) ───────────
// Source: DEA, "Controlled Substances - Alphabetical Order" (21 CFR 1308.12 to 1308.15),
// https://www.deadiversion.usdoj.gov/schedules/orangebook/c_cs_alpha.pdf. Matched by
// generic drug name in the formulary drug name or the CDM description. A controlled
// drug does not change Medicare payment; the attribute only ranks unit-multiplier
// findings (HY-8, #11), since a unit error on a controlled drug matters most to
// pharmacy. Illustrative list of the drugs hospitals stock; check it against the DEA list.

const SCHEDULE: [RegExp, "II" | "III" | "IV" | "V"][] = [
  [/\b(fentanyl|sufentanil|remifentanil|alfentanil|morphine|hydromorphone|dilaudid|meperidine|demerol|oxycodone|oxymorphone|hydrocodone|methadone|levorphanol|tapentadol|codeine sulfate|cocaine|amphetamine|methylphenidate|lisdexamfetamine|dextroamphetamine|pentobarbital|nabilone)\b/i, "II"],
  [/\b(ketamine|buprenorphine|testosterone|nandrolone|oxandrolone|dronabinol|butalbital|benzphetamine|perampanel|tylenol (w\/|with) codeine|acetaminophen.{0,12}codeine)\b/i, "III"],
  [/\b(midazolam|lorazepam|diazepam|alprazolam|clonazepam|chlordiazepoxide|temazepam|phenobarbital|tramadol|butorphanol|pentazocine|zolpidem|eszopiclone|carisoprodol|modafinil|armodafinil|phentermine|remimazolam|suvorexant|lemborexant)\b/i, "IV"],
  [/\b(pregabalin|lacosamide|brivaracetam|cenobamate|diphenoxylate|lomotil|codeine (cough|syrup))\b/i, "V"],
];

/** DEA schedule of a drug by name or description, or null when it is not a controlled substance on this list. */
export function controlledSchedule(...texts: (string | null | undefined)[]): "II" | "III" | "IV" | "V" | null {
  const t = texts.filter(Boolean).join(" ");
  if (!t) return null;
  for (const [re, s] of SCHEDULE) if (re.test(t)) return s;
  return null;
}
