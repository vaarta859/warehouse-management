import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import nodemailer from "nodemailer";
import prisma from "../config/prisma.js";
import { supabase, SUPABASE_BUCKET } from "../config/supabase.js";
import { recordAuditLog } from "./auditLog.js";
import { isInvoiceDocCategory } from "./outwardWorkflow.js";
import { loadMailSettings } from "./mailSettings.js";

/**
 * =========================================================
 * INVOICE MAIL  (outward, after the Account team submits documents)
 *
 * Sent to "Bill to - Email" ONLY when:
 *   1. the entry has a valid Bill to email, AND
 *   2. an invoice document (file) is uploaded - it is attached to the mail.
 * It is sent when the Account team presses Submit, or the Super admin presses Update, and a NEW invoice file was
 *   uploaded since the last mail (only the new file is attached). If the Bill to email was changed in that Update,
 *   the new address gets every invoice of the entry.
 * It never throws: a mail problem must not fail the Account's "Submit".
 *
 * Sales / Super admin can edit the mail with the mail button on the outward list page: CC, BCC, subject, body and
 * extra attachments are saved once (a small file in storage, see mailSettings.js - no database table) and used for
 * every invoice mail. Nothing saved = the default mail below. It always goes to the entry's "Bill to - Email".
 *
 * HOW IT IS SENT (.env) - pick ONE:
 *
 *   A) Brevo HTTPS API  (works on Render's FREE plan, which blocks SMTP ports 25 / 465 / 587)
 *        BREVO_API_KEY      API key from Brevo > Settings > SMTP & API > API Keys (NOT the SMTP key)
 *        MAIL_FROM_EMAIL    a sender that is "Verified" in Brevo, e.g. care@etricapower.com
 *        MAIL_FROM_NAME     e.g. ETRICA POWER
 *      Brevo > Security > Authorised IPs: blocking must be OFF (Render's IP changes), or the API answers 401.
 *
 *   B) SMTP  (used only when BREVO_API_KEY is not set; needs a host that allows SMTP ports)
 *        SMTP_HOST, SMTP_PORT (587 default), SMTP_USER, SMTP_PASS
 *        MAIL_FROM   e.g.  "Company Name <accounts@company.com>"  (defaults to SMTP_USER)
 * =========================================================
 */

export const INVOICE_MAIL_SUBJECT = "Pre-Commissioning Check List, Invoice & Dispatch Details";
const MAIL_SENT_ACTION = "INVOICE_MAIL_SENT";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// "a@x.com, b@y.com; c@z.com" -> { list: [...unique valid], invalid: [...] }
export function parseEmailList(value) {
  const parts = String(value ?? "").split(/[\s,;]+/).map((v) => v.trim()).filter(Boolean);
  const list = [];
  const invalid = [];
  for (const p of parts) {
    if (!EMAIL_RE.test(p)) invalid.push(p);
    else if (!list.some((x) => x.toLowerCase() === p.toLowerCase())) list.push(p);
  }
  return { list, invalid };
}

let transporter = null;
function getTransporter() {
  if (transporter) return transporter;
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) return null;
  const port = Number(SMTP_PORT) || 587;
  transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port,
    secure: port === 465,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 60000,
    auth: { user: SMTP_USER.trim(), pass: SMTP_PASS.replace(/\s+/g, "") },
  });
  return transporter;
}

// ---------------------------------------------------------------------------
// BREVO (HTTPS API, port 443)
// ---------------------------------------------------------------------------
const BREVO_URL = "https://api.brevo.com/v3/smtp/email";
const BREVO_MAX_ATTACHMENT_BYTES = 14 * 1024 * 1024; // Brevo allows 20 MB per mail in total, base64 adds about a third

const brevoKey = () => String(process.env.BREVO_API_KEY || "").trim();

// "ETRICA POWER <care@etricapower.com>"  ->  { name, email }
function parseFrom(value) {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(String(value || ""));
  if (m) return { name: m[1].trim(), email: m[2].trim() };
  const email = String(value || "").trim();
  return EMAIL_RE.test(email) ? { name: "", email } : null;
}

function brevoSender() {
  const email = String(process.env.MAIL_FROM_EMAIL || "").trim();
  const name = String(process.env.MAIL_FROM_NAME || "ETRICA POWER").trim();
  if (email) return { name, email };
  const fromEnv = parseFrom(process.env.MAIL_FROM) || parseFrom(process.env.SMTP_USER);
  return fromEnv ? { name: fromEnv.name || name, email: fromEnv.email } : null;
}

const attachmentBuffer = (a) => (a.content ? Buffer.from(a.content) : fs.readFileSync(a.path));

export function buildBrevoPayload({ sender, to, cc, bcc, subject, text, html, attachments }) {
  const toList = parseEmailList(to).list;
  const lower = (list) => list.map((x) => x.toLowerCase());
  // Brevo rejects an address that is listed twice, so CC / BCC drop what is already in To (and BCC what is in CC).
  const ccList = parseEmailList(cc).list.filter((x) => !lower(toList).includes(x.toLowerCase()));
  const bccList = parseEmailList(bcc).list.filter((x) => ![...lower(toList), ...lower(ccList)].includes(x.toLowerCase()));
  const asRecipients = (list) => list.map((email) => ({ email }));

  const files = attachments.map((a) => ({ name: a.filename, buf: attachmentBuffer(a) }));
  const total = files.reduce((sum, f) => sum + f.buf.length, 0);
  if (total > BREVO_MAX_ATTACHMENT_BYTES) {
    throw new Error(`Mail attachments are too big (${(total / 1024 / 1024).toFixed(1)} MB, max ${BREVO_MAX_ATTACHMENT_BYTES / 1024 / 1024} MB)`);
  }

  return {
    sender,
    to: asRecipients(toList),
    ...(ccList.length ? { cc: asRecipients(ccList) } : {}),
    ...(bccList.length ? { bcc: asRecipients(bccList) } : {}),
    subject,
    textContent: text,
    htmlContent: html,
    ...(files.length ? { attachment: files.map((f) => ({ name: f.name, content: f.buf.toString("base64") })) } : {}),
  };
}

async function brevoSend(mail) {
  const res = await fetch(BREVO_URL, {
    method: "POST",
    headers: { "api-key": brevoKey(), "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(buildBrevoPayload(mail)),
    signal: AbortSignal.timeout(60000),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`Brevo ${res.status}: ${body}`);
  try {
    return JSON.parse(body);
  } catch {
    return {};
  }
}

const esc = (v) =>
  String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---------------------------------------------------------------------------
// MAIL BODY - edit the wording here (plain text; links and e-mail ids become clickable in the HTML version).
// ---------------------------------------------------------------------------
export const MAIL_BODY = `Dear Sir,

Greetings from ETRICA POWER!

PFA the Invoice as per the rate given to you earlier and also attached Dispatch Details with it.

For commissioning support from Etrica Power Technical team (on-call), please call on following numbers:-

1. Mr. Dinesh (Rajasthan) :- 92612 00519
2. Mr. Sirajuddin (Jaipur) :- 9509018657
3. Mr. Surajmal Bhati (Rajasthan) :- 6367691922
4. Mr. Mukesh Meena (Bikaner) :- 9251938085
5. Mr. Prem Gehlot (Jodhpur) :- 9251938084

You will be connected to the designated service engineer for commissioning.

Please send the attached filled Pre-Commissioning Checklist to Etrica team on following e-mail IDs at the time of commissioning for a hassle free support:

· akash@etricapower.com
· mukesh@etricapower.com
· siraj@etricapower.com
· suraj@etricapower.com

Also, please find the link to fill the warranty certificates form :  https://forms.zohopublic.com/Sungrow_India/form/WarrantyCertificate/formperma/8d1RuW381HCSDo0GmtRr_LXXvzCB_zBS_ctEk0HQ18I

PFA SOP document to register complaint in Sungrow India Pvt Ltd (in case of any fault in inverter).

Kindly note the test certificates are enclosed in the inverter box.

Please report any damage while receipt of the material, later no claim can be done.

While opening the box, please make a video with the serial number of the inverter visible.

Thank you so much for your support and cooperation throughout the deal. Kindly share your valuable feedback with us in terms of your overall experience with Etrica Power.

Thank you and have a good day!

Best Regards,`;

function buildBody(bodyText = MAIL_BODY) {
  const html = esc(bodyText)
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')
    .replace(/([\w.+-]+@[\w-]+\.[\w.-]+)/g, '<a href="mailto:$1">$1</a>')
    .replace(/\n/g, "<br/>");
  return { text: bodyText, html: `<div style="font-family:Arial,sans-serif;font-size:14px">${html}</div>` };
}

// Fixed files attached to EVERY invoice mail (Pre-Commissioning Checklist, SOP to register a Sungrow complaint ...).
// Put the files in  src/assets/mail-attachments/  (or the folder set in MAIL_ATTACHMENTS_DIR).
const STATIC_ATTACHMENTS_DIR =
  process.env.MAIL_ATTACHMENTS_DIR ||
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "mail-attachments");

export const staticAttachmentNames = () => staticAttachments().map((a) => a.filename);

function staticAttachments() {
  try {
    return fs
      .readdirSync(STATIC_ATTACHMENTS_DIR, { withFileTypes: true })
      .filter((f) => f.isFile() && !f.name.startsWith(".") && !/^readme\.txt$/i.test(f.name))
      .map((f) => ({ filename: f.name, path: path.join(STATIC_ATTACHMENTS_DIR, f.name) }));
  } catch {
    return [];
  }
}

const extOf = (key) => {
  const m = /\.([a-z0-9]{1,5})$/i.exec(String(key || ""));
  return m ? `.${m[1].toLowerCase()}` : "";
};

// When the last invoice mail of this entry was sent (null = never).
export async function lastInvoiceMailAt(minId) {
  const last = await prisma.auditLog.findFirst({
    where: { entityType: "OUTWARD", entityId: minId, action: MAIL_SENT_ACTION },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  return last?.createdAt ?? null;
}

export async function sendInvoiceMail({ minId, userId, warehouseId, all = false }) {
  try {
    const min = await prisma.min.findUnique({
      where: { id: minId },
      select: {
        id: true, outwardNumber: true, customerName: true, billToEmail: true,
        vehicleNumber: true, transporterName: true, shipToLocation: true,
      },
    });
    if (!min) return { sent: false, reason: "entry not found" };
    const skip = (reason) => {
      console.log(`Invoice mail skipped for ${min.outwardNumber}: ${reason}`);
      return { sent: false, reason };
    };

    const to = String(min.billToEmail || "").trim();
    if (!EMAIL_RE.test(to)) return skip("no valid Bill to email");

    // The mail edited with the mail button (CC / BCC / subject / body / extra files); defaults when nothing is saved.
    const draft = await loadMailSettings();
    const cc = parseEmailList(draft?.cc).list.join(", ");
    const bcc = parseEmailList(draft?.bcc).list.join(", ");

    const docs = await prisma.document.findMany({
      where: { linkedType: "outward", linkedId: minId },
      orderBy: { uploadedAt: "asc" },
      select: { docCategory: true, fileKey: true, fileType: true, uploadedAt: true },
    });
    let invoices = docs.filter((d) => isInvoiceDocCategory(d.docCategory));

    // all = true  -> every invoice of the entry (used when the Bill to email was changed: the new address gets them all).
    // all = false -> only the invoice file(s) uploaded since the last invoice mail of this entry (all of them if none was sent yet).
    if (!all) {
      const lastAt = await lastInvoiceMailAt(minId);
      if (lastAt) invoices = invoices.filter((d) => d.uploadedAt > lastAt);
    }
    if (!invoices.length) return skip("no new invoice document");

    const useBrevo = Boolean(brevoKey());
    const mailer = useBrevo ? null : getTransporter();
    if (!useBrevo && !mailer) {
      console.warn("Invoice mail skipped: set BREVO_API_KEY (or SMTP_HOST / SMTP_USER / SMTP_PASS) in .env");
      return { sent: false, reason: "mail not configured" };
    }
    const sender = useBrevo ? brevoSender() : null;
    if (useBrevo && !sender) {
      console.warn("Invoice mail skipped: set MAIL_FROM_EMAIL (a sender verified in Brevo) in .env");
      return { sent: false, reason: "mail sender not configured" };
    }

    // Always sent as "ETRICA POWER" (MAIL_FROM / MAIL_FROM_NAME) - no user name, no Reply-To.
    const from = process.env.MAIL_FROM || (process.env.SMTP_USER ? `"ETRICA POWER" <${process.env.SMTP_USER.trim()}>` : undefined);

    const attachments = [];
    for (const [i, d] of invoices.entries()) {
      const { data, error } = await supabase.storage.from(SUPABASE_BUCKET).download(d.fileKey);
      if (error || !data) throw new Error(`Invoice download failed: ${error?.message || "no data"}`);
      const base = `${String(d.docCategory).trim() || "Invoice"}${invoices.length > 1 ? `-${i + 1}` : ""}`;
      attachments.push({
        filename: `${base.replace(/[^\w.\- ]+/g, "_")}${extOf(d.fileKey)}`,
        content: Buffer.from(await data.arrayBuffer()),
        contentType: d.fileType || undefined,
      });
    }

    // Extra documents the Account team added to this mail.
    const extras = Array.isArray(draft?.attachments) ? draft.attachments : [];
    for (const f of extras) {
      const { data, error } = await supabase.storage.from(SUPABASE_BUCKET).download(f.key);
      if (error || !data) throw new Error(`Mail attachment download failed (${f.name}): ${error?.message || "no data"}`);
      attachments.push({ filename: f.name, content: Buffer.from(await data.arrayBuffer()), contentType: f.type || undefined });
    }

    const { text, html } = buildBody(String(draft?.body || "").trim() ? draft.body : MAIL_BODY);
    attachments.push(...staticAttachments());
    const subject = String(draft?.subject || "").trim() || INVOICE_MAIL_SUBJECT;
    console.log(`Invoice mail: sending ${min.outwardNumber} to ${to} via ${useBrevo ? "Brevo" : "SMTP"} (${attachments.length} attachment(s))`);
    if (useBrevo) {
      await brevoSend({ sender, to, cc, bcc, subject, text, html, attachments });
    } else {
      await mailer.sendMail({
        from,
        to,
        ...(cc ? { cc } : {}),
        ...(bcc ? { bcc } : {}),
        subject,
        text,
        html,
        attachments,
      });
    }

    await recordAuditLog(prisma, {
      entityType: "OUTWARD",
      entityId: minId,
      entityNumber: min.outwardNumber,
      action: MAIL_SENT_ACTION,
      description: `Invoice mail sent to ${to}${cc ? ` (CC: ${cc})` : ""}`,
      userId,
      warehouseId: warehouseId ?? null,
    });
    console.log(`Invoice mail: sent ${min.outwardNumber} to ${to}`);
    return { sent: true };
  } catch (err) {
    console.error("Invoice mail failed:", err);
    return { sent: false, reason: err.message };
  }
}
