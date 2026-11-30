const IMAGE_WORDS = /\b(image|picture|photo|photograph|illustration|render|poster|logo|drawing|painting|artwork|banner|mockup)\b/i;

/**
 * Turns tool arguments into the text sent to the image generation site.
 * Adds an explicit "Generate an image" lead when the prompt doesn't already ask for one,
 * so the chat assistant doesn't answer with text instead.
 */
export function buildPrompt({ prompt, aspect_ratio, raw_prompt = false, hasReferences = false }) {
  let text = String(prompt).trim();
  if (!raw_prompt && !hasReferences && !IMAGE_WORDS.test(text)) text = `Generate an image: ${text}`;
  if (aspect_ratio) text += `\nAspect ratio: ${aspect_ratio}.`;
  return text;
}

/** Filesystem-safe, short slug for file names. */
export function slug(s, max = 40) {
  return String(s).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "") || "image";
}
