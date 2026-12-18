import { supabase, SUPABASE_BUCKET } from "../config/supabase.js";

/**
 * The editable outward mail (CC, BCC, subject, body, extra files) is ONE setting for the whole app.
 * It is a small JSON file in the storage bucket - no database table, no Prisma change.
 *
 *   mail-settings/outward-mail.json   { cc, bcc, subject, body, attachments: [{ key, name, size, type }], updatedAt }
 *   mail-settings/files/...           the extra documents
 *
 * Empty subject / body = the default wording (invoiceMail.js).
 */
export const MAIL_SETTINGS_KEY = "mail-settings/outward-mail.json";
export const MAIL_FILES_FOLDER = "mail-settings/files/";

export async function loadMailSettings() {
  try {
    const { data, error } = await supabase.storage.from(SUPABASE_BUCKET).download(MAIL_SETTINGS_KEY);
    if (error || !data) return null;
    const parsed = JSON.parse(await data.text());
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export async function saveMailSettings(settings) {
  const body = Buffer.from(JSON.stringify(settings), "utf8");
  const { error } = await supabase.storage.from(SUPABASE_BUCKET).upload(MAIL_SETTINGS_KEY, body, {
    contentType: "application/json", cacheControl: "0", upsert: true,
  });
  if (error) throw Object.assign(new Error(`Failed to save the mail: ${error.message}`), { status: 500 });
}
