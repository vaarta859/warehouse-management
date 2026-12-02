// -------------------------------------------------
// Permanent file links (used by the Excel export).
//
// A signed storage URL always expires, so a link saved in an Excel file would stop working. Instead the sheet gets
// a link to  /api/files/open?t=<doc|pi|proof>&id=<id>[&item=<id>]  on THIS server. When someone opens it, the
// server makes a fresh short-lived storage URL and redirects to it - so the link never expires.
//
// There is NO secret / JWT / env setting involved. The link is protected by the record id itself, which is a random
// UUID (122 random bits), so it cannot be guessed. Anyone who HAS the link can open that one file; deleting the file
// (or the entry) kills the link.
// -------------------------------------------------
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS = ["doc", "pi", "proof"];

// payload: { t: "doc", id } | { t: "pi", id } | { t: "proof", id, itemId }
export function fileLinkPath({ t, id, itemId }) {
  const q = new URLSearchParams({ t, id: String(id) });
  if (itemId) q.set("item", String(itemId));
  return `/api/files/open?${q.toString()}`;
}

// Reads + validates the link's query. Returns { t, id, itemId } or null when it is not a valid link.
export function readFileLink(query = {}) {
  const t = String(query.t || "");
  const id = String(query.id || "");
  const itemId = query.item ? String(query.item) : "";
  if (!KINDS.includes(t) || !UUID_RE.test(id)) return null;
  if (t === "proof" && !UUID_RE.test(itemId)) return null;
  return { t, id, itemId };
}

export const wantsPermanentLink = (req) => req.query.permanent === "1" || req.query.permanent === "true";
