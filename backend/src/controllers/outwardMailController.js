import { supabase, SUPABASE_BUCKET } from "../config/supabase.js";
import { INVOICE_MAIL_SUBJECT, MAIL_BODY, parseEmailList, staticAttachmentNames } from "../utils/invoiceMail.js";
import { loadMailSettings, saveMailSettings, MAIL_FILES_FOLDER } from "../utils/mailSettings.js";

/**
 * =========================================================
 * MAIL EDITOR  (mail button on the outward list page)
 *
 *   GET  /api/outward/mail-settings        the mail as it will be sent (saved version, else the defaults)
 *   PUT  /api/outward/mail-settings        save CC / BCC / subject / body / extra files
 *   GET  /api/outward/mail-settings/file   link of one extra file (?key=...)
 *
 * Only Sales and the Super admin. One setting for the whole app, stored as a file in storage (no database table).
 * Nothing is sent from here: the mail goes out by itself (invoiceMail.js) when Account submits the documents.
 * =========================================================
 */
const MAX_EXTRA_FILES = 5;
const MAX_SUBJECT = 300;
const MAX_BODY = 20000;
const normText = (v) => String(v ?? "").replace(/\r\n/g, "\n").trim();

function buildResponse(saved) {
  return {
    draft: {
      cc: saved?.cc ?? "",
      bcc: saved?.bcc ?? "",
      subject: saved?.subject || INVOICE_MAIL_SUBJECT,
      body: saved?.body || MAIL_BODY,
      attachments: Array.isArray(saved?.attachments) ? saved.attachments : [],
      saved: Boolean(saved),
      updatedAt: saved?.updatedAt ?? null,
    },
    defaults: { subject: INVOICE_MAIL_SUBJECT, body: MAIL_BODY },
    fixedAttachments: staticAttachmentNames(),
  };
}

export async function getMailSettings(req, res) {
  try {
    return res.json({ data: buildResponse(await loadMailSettings()) });
  } catch (error) {
    console.error("Get mail settings error:", error);
    return res.status(500).json({ message: error.message || "Failed to load the mail" });
  }
}

export async function saveMailSettingsHandler(req, res) {
  const uploadedKeys = [];
  try {
    let payload = {};
    try {
      payload = JSON.parse(req.body?.payload || "{}");
    } catch {
      return res.status(400).json({ message: "Invalid mail data" });
    }

    const cc = parseEmailList(payload.cc);
    const bcc = parseEmailList(payload.bcc);
    const bad = [...cc.invalid, ...bcc.invalid];
    if (bad.length) return res.status(400).json({ message: `Invalid email address: ${bad.slice(0, 3).join(", ")}` });

    const subject = String(payload.subject ?? "").trim();
    const body = normText(payload.body);
    if (subject.length > MAX_SUBJECT) return res.status(400).json({ message: `Subject is too long (max ${MAX_SUBJECT} characters)` });
    if (body.length > MAX_BODY) return res.status(400).json({ message: "Mail body is too long" });

    const existing = await loadMailSettings();
    const current = Array.isArray(existing?.attachments) ? existing.attachments : [];
    const keep = new Set(Array.isArray(payload.keepKeys) ? payload.keepKeys : current.map((a) => a.key));
    const kept = current.filter((a) => keep.has(a.key));
    const dropped = current.filter((a) => !keep.has(a.key));

    const files = req.files || [];
    if (kept.length + files.length > MAX_EXTRA_FILES) {
      return res.status(400).json({ message: `You can attach at most ${MAX_EXTRA_FILES} extra documents` });
    }

    const stamp = Date.now();
    const added = [];
    for (const [i, file] of files.entries()) {
      const clean = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/_+/g, "_");
      const key = `${MAIL_FILES_FOLDER}${stamp}-${i}-${clean}`;
      const { error } = await supabase.storage.from(SUPABASE_BUCKET).upload(key, file.buffer, {
        contentType: file.mimetype, cacheControl: "3600", upsert: false,
      });
      if (error) throw Object.assign(new Error(`Failed to upload ${file.originalname}: ${error.message}`), { status: 500 });
      uploadedKeys.push(key);
      added.push({ key, name: file.originalname, size: file.size, type: file.mimetype });
    }

    const settings = {
      cc: cc.list.join(", "),
      bcc: bcc.list.join(", "),
      // Only what differs from the default is stored, so untouched wording keeps following the default.
      subject: !subject || subject === INVOICE_MAIL_SUBJECT ? "" : subject,
      body: !body || body === normText(MAIL_BODY) ? "" : body,
      attachments: [...kept, ...added],
      updatedAt: new Date().toISOString(),
      updatedById: req.user.id,
    };
    await saveMailSettings(settings);

    if (dropped.length) {
      const { error } = await supabase.storage.from(SUPABASE_BUCKET).remove(dropped.map((a) => a.key));
      if (error) console.error("Mail file cleanup failed:", error.message);
    }
    return res.json({ message: "Mail saved. It will be sent automatically when the documents are submitted.", data: buildResponse(settings) });
  } catch (error) {
    if (uploadedKeys.length) await supabase.storage.from(SUPABASE_BUCKET).remove(uploadedKeys).catch(() => {});
    console.error("Save mail settings error:", error);
    return res.status(error.status || 500).json({ message: error.message || "Failed to save the mail" });
  }
}

export async function downloadMailFile(req, res) {
  try {
    const saved = await loadMailSettings();
    const file = (Array.isArray(saved?.attachments) ? saved.attachments : []).find((a) => a.key === req.query.key);
    if (!file) return res.status(404).json({ message: "File not found" });
    const asDownload = req.query.download === "1" || req.query.download === "true";
    const { data, error } = await supabase.storage
      .from(SUPABASE_BUCKET)
      .createSignedUrl(file.key, 60 * 5, asDownload ? { download: file.name } : undefined);
    if (error || !data?.signedUrl) return res.status(404).json({ message: "File not found" });
    return res.json({ data: { url: data.signedUrl } });
  } catch (error) {
    console.error("Mail file error:", error);
    return res.status(500).json({ message: error.message || "Failed to open the file" });
  }
}
