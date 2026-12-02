import prisma from "../config/prisma.js";
import { supabase, SUPABASE_BUCKET } from "../config/supabase.js";
import { outwardFolder, tempProofFolder } from "../utils/outwardWorkflow.js";
import { readFileLink } from "../utils/fileLinks.js";

// GET /api/files/open?t=<doc|pi|proof>&id=<id>[&item=<id>]   (public - the random id in the link is the permission)
// Finds the file the token points to, makes a fresh 5-minute storage URL and redirects to it.
export async function openFileLink(req, res) {
  try {
    const payload = readFileLink(req.query);
    if (!payload) return res.status(400).send("This link is not valid.");

    let keys = [];
    if (payload.t === "doc") {
      const doc = await prisma.document.findUnique({ where: { id: payload.id }, select: { fileKey: true } });
      if (doc?.fileKey) keys = [doc.fileKey];
    } else if (payload.t === "proof") {
      const item = await prisma.minItem.findUnique({ where: { id: payload.itemId }, select: { minId: true, proofFileKey: true } });
      if (item?.proofFileKey && item.minId === payload.id) keys = [item.proofFileKey];
    } else if (payload.t === "pi") {
      const min = await prisma.min.findUnique({ where: { id: payload.id }, select: { id: true, outwardNumber: true, piFileKey: true } });
      if (min?.piFileKey) {
        const base = min.piFileKey.split("/").pop();
        // The PI can still be in the temporary folder right after the entry is created - try each place.
        keys = [...new Set([min.piFileKey, `${outwardFolder(min.outwardNumber)}${base}`, `${tempProofFolder(min.id)}${base}`])];
      }
    }
    if (!keys.length) return res.status(404).send("This file is no longer available.");

    for (const key of keys) {
      const { data, error } = await supabase.storage.from(SUPABASE_BUCKET).createSignedUrl(key, 60 * 5);
      if (!error && data?.signedUrl) return res.redirect(302, data.signedUrl);
    }
    return res.status(404).send("This file is no longer available.");
  } catch (error) {
    console.error("Open file link error:", error);
    return res.status(500).send("Unable to open this file.");
  }
}
