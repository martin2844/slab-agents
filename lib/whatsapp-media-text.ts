// Text the agent sees for received WhatsApp media. Kept free of server-only
// imports so the webhook, worker and tests share one wording.

function withCaption(text: string, caption: string) {
  return caption.trim()
    ? `${text}\nCaption written by the contact: ${caption.trim()}`
    : text;
}

export function whatsappMediaPlaceholder(caption: string) {
  return withCaption(
    "[Attachment received. Its contents are unavailable; ask for text if needed.]",
    caption,
  );
}

export function whatsappVoiceNoteText(transcript: string, caption = "") {
  return withCaption(
    `[Voice note from the contact, automatically transcribed (may contain errors)]: ${transcript.trim() || "(no speech detected)"}`,
    caption,
  );
}

export function whatsappImageText(description: string, caption = "") {
  return withCaption(
    `[Image from the contact, automatically described]: ${description.trim()}`,
    caption,
  );
}

export function whatsappUnsupportedMediaText(
  kind: string,
  caption = "",
  filename?: string | null,
) {
  return withCaption(
    `[${kind} received${filename ? ` (${filename})` : ""}. Its contents are unavailable; ask for text if needed.]`,
    caption,
  );
}
