import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import prisma from "../config/prisma.js";
import { supabase, SUPABASE_BUCKET } from "../config/supabase.js";
import { recordAuditLog } from "./auditLog.js";
import { isInvoiceDocCategory } from "./outwardWorkflow.js";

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
 * .env settings: BREVO_API_KEY, MAIL_FROM_EMAIL, MAIL_FROM_NAME (see brevoSend below)
 * =========================================================
 */

export const INVOICE_MAIL_SUBJECT = "Pre-Commissioning Check List, Invoice & Dispatch Details";
const MAIL_SENT_ACTION = "INVOICE_MAIL_SENT";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Sent through Brevo's HTTPS API (port 443). Render's free plan blocks SMTP ports, so SMTP cannot be used there.
// .env:  BREVO_API_KEY      API key from Brevo (SMTP & API -> API Keys)
//        MAIL_FROM_EMAIL    a sender address verified in Brevo (Senders, Domains & Dedicated IPs)
//        MAIL_FROM_NAME     optional, default "ETRICA POWER"
const BREVO_URL = "https://api.brevo.com/v3/smtp/email";

async function brevoSend({ to, subject, text, html, attachments }) {
  const apiKey = (process.env.BREVO_API_KEY || "").trim();
  const senderEmail = (process.env.MAIL_FROM_EMAIL || "").trim();
  if (!apiKey || !senderEmail) {
    const err = new Error("BREVO_API_KEY / MAIL_FROM_EMAIL are not set");
    err.code = "MAIL_NOT_CONFIGURED";
    throw err;
  }
  const res = await fetch(BREVO_URL, {
    method: "POST",
    headers: { "api-key": apiKey, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: { name: (process.env.MAIL_FROM_NAME || "ETRICA POWER").trim(), email: senderEmail },
      to: [{ email: to }],
      subject,
      htmlContent: html,
      textContent: text,
      attachment: attachments.map((a) => ({ name: a.filename, content: a.content.toString("base64") })),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Brevo ${res.status}: ${body.slice(0, 300)}`);
  }
}

const esc = (v) =>
  String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---------------------------------------------------------------------------
// MAIL BODY - edit the wording here (plain text; links and e-mail ids become clickable in the HTML version).
// ---------------------------------------------------------------------------
const MAIL_BODY = `Dear Sir,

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

function buildBody() {
  const html = esc(MAIL_BODY)
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')
    .replace(/([\w.+-]+@[\w-]+\.[\w.-]+)/g, '<a href="mailto:$1">$1</a>')
    .replace(/\n/g, "<br/>");
  return { text: MAIL_BODY, html: `<div style="font-family:Arial,sans-serif;font-size:14px">${html}</div>` };
}

// Fixed files attached to EVERY invoice mail (Pre-Commissioning Checklist, SOP to register a Sungrow complaint ...).
// Put the files in  src/assets/mail-attachments/  (or the folder set in MAIL_ATTACHMENTS_DIR).
const STATIC_ATTACHMENTS_DIR =
  process.env.MAIL_ATTACHMENTS_DIR ||
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "mail-attachments");

function staticAttachments() {
  try {
    return fs
      .readdirSync(STATIC_ATTACHMENTS_DIR, { withFileTypes: true })
      .filter((f) => f.isFile() && !f.name.startsWith(".") && !/^readme\.txt$/i.test(f.name))
      .map((f) => ({ filename: f.name, content: fs.readFileSync(path.join(STATIC_ATTACHMENTS_DIR, f.name)) }));
  } catch {
    return [];
  }
}

const extOf = (key) => {
  const m = /\.([a-z0-9]{1,5})$/i.exec(String(key || ""));
  return m ? `.${m[1].toLowerCase()}` : "";
};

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

    const to = String(min.billToEmail || "").trim();
    if (!EMAIL_RE.test(to)) return { sent: false, reason: "no bill to email" };

    const docs = await prisma.document.findMany({
      where: { linkedType: "outward", linkedId: minId },
      orderBy: { uploadedAt: "asc" },
      select: { docCategory: true, fileKey: true, fileType: true, uploadedAt: true },
    });
    let invoices = docs.filter((d) => isInvoiceDocCategory(d.docCategory));

    // all = true  -> every invoice of the entry (used when the Bill to email was changed: the new address gets them all).
    // all = false -> only the invoice file(s) uploaded since the last invoice mail of this entry (all of them if none was sent yet).
    if (!all) {
      const last = await prisma.auditLog.findFirst({
        where: { entityType: "OUTWARD", entityId: minId, action: MAIL_SENT_ACTION },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      });
      if (last) invoices = invoices.filter((d) => d.uploadedAt > last.createdAt);
    }
    if (!invoices.length) return { sent: false, reason: "no new invoice document" };

    const attachments = [];
    for (const [i, d] of invoices.entries()) {
      const { data, error } = await supabase.storage.from(SUPABASE_BUCKET).download(d.fileKey);
      if (error || !data) throw new Error(`Invoice download failed: ${error?.message || "no data"}`);
      const base = `${String(d.docCategory).trim() || "Invoice"}${invoices.length > 1 ? `-${i + 1}` : ""}`;
      attachments.push({
        filename: `${base.replace(/[^\w.\- ]+/g, "_")}${extOf(d.fileKey)}`,
        content: Buffer.from(await data.arrayBuffer()),
      });
    }

    const { text, html } = buildBody();
    attachments.push(...staticAttachments());
    await brevoSend({ to, subject: INVOICE_MAIL_SUBJECT, text, html, attachments });

    await recordAuditLog(prisma, {
      entityType: "OUTWARD",
      entityId: minId,
      entityNumber: min.outwardNumber,
      action: MAIL_SENT_ACTION,
      description: `Invoice mail sent to ${to}`,
      userId,
      warehouseId: warehouseId ?? null,
    });
    return { sent: true };
  } catch (err) {
    console.error("Invoice mail failed:", err);
    return { sent: false, reason: err.message };
  }
}
