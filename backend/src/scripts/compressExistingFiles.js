// One-time job: compresses documents that are ALREADY saved in Supabase storage
// (inward, outward, transfer documents, payment proofs and PI files).
//
//   cd backend
//   node src/scripts/compressExistingFiles.js              -> DRY RUN: shows how much space would be saved, changes nothing
//   node src/scripts/compressExistingFiles.js --apply      -> really compresses and updates the database
//   node src/scripts/compressExistingFiles.js --apply --limit=50   -> only the first 50 files (try a small batch first)
//
// Safe order for every file: download -> compress -> upload the new copy -> update the database rows
// -> only then delete the old copy. A file that fails is left exactly as it was. Running it again is fine:
// files that are already small are skipped. Needs: npm install sharp pdf-lib
import "dotenv/config";
import prisma from "../config/prisma.js";
import { supabase, SUPABASE_BUCKET } from "../config/supabase.js";
import { compressUploadedFile } from "../utils/compressFile.js";

const APPLY = process.argv.includes("--apply");
const LIMIT = Number((process.argv.find((a) => a.startsWith("--limit=")) || "").split("=")[1]) || Infinity;
const CONCURRENCY = 3;
const MIME = { pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };

const extOf = (key) => (String(key).includes(".") ? String(key).split(".").pop().toLowerCase() : "");
const swapExt = (name, ext) => (name ? (/\.[^.]+$/.test(name) ? name.replace(/\.[^.]+$/, `.${ext}`) : `${name}.${ext}`) : name);
const mb = (n) => (n / 1024 / 1024).toFixed(2);

async function collectKeys() {
  const refs = new Map(); // fileKey -> { docs: [], items: [], pis: [] }
  const add = (key, kind, id) => {
    if (!key) return;
    if (!refs.has(key)) refs.set(key, { docs: [], items: [], pis: [] });
    refs.get(key)[kind].push(id);
  };
  const [docs, items, pis] = await Promise.all([
    prisma.document.findMany({ select: { id: true, fileKey: true } }),
    prisma.minItem.findMany({ where: { proofFileKey: { not: null } }, select: { id: true, proofFileKey: true } }),
    prisma.min.findMany({ where: { piFileKey: { not: null } }, select: { id: true, piFileKey: true } }),
  ]);
  docs.forEach((d) => add(d.fileKey, "docs", d.id));
  items.forEach((i) => add(i.proofFileKey, "items", i.id));
  pis.forEach((p) => add(p.piFileKey, "pis", p.id));
  return refs;
}

async function processKey(key, ref) {
  const ext = extOf(key);
  if (!MIME[ext]) return { status: "skipped", reason: "type" };

  const { data: blob, error } = await supabase.storage.from(SUPABASE_BUCKET).download(key);
  if (error || !blob) return { status: "failed", reason: `download: ${error?.message || "empty"}` };
  const buffer = Buffer.from(await blob.arrayBuffer());
  const before = buffer.length;

  const file = { buffer, size: before, mimetype: MIME[ext], originalname: key.split("/").pop() };
  await compressUploadedFile(file);
  if (file.size >= before) return { status: "skipped", reason: "already small", before, after: before };
  if (!APPLY) return { status: "would", before, after: file.size };

  const newExt = extOf(file.originalname) || ext;
  const newKey = newExt === ext ? key : key.replace(/\.[^.]+$/, `.${newExt}`);

  const up = await supabase.storage.from(SUPABASE_BUCKET).upload(newKey, file.buffer, {
    contentType: file.mimetype, cacheControl: "3600", upsert: newKey === key,
  });
  if (up.error) return { status: "failed", reason: `upload: ${up.error.message}` };

  try {
    if (ref.docs.length) await prisma.document.updateMany({ where: { id: { in: ref.docs } }, data: { fileKey: newKey, fileType: file.mimetype, fileSize: file.size } });
    for (const id of ref.items) {
      const row = await prisma.minItem.findUnique({ where: { id }, select: { proofFileName: true } });
      await prisma.minItem.update({ where: { id }, data: { proofFileKey: newKey, proofFileType: file.mimetype, proofFileName: swapExt(row?.proofFileName, newExt) } });
    }
    for (const id of ref.pis) {
      const row = await prisma.min.findUnique({ where: { id }, select: { piFileName: true } });
      await prisma.min.update({ where: { id }, data: { piFileKey: newKey, piFileType: file.mimetype, piFileName: swapExt(row?.piFileName, newExt) } });
    }
  } catch (err) {
    if (newKey !== key) await supabase.storage.from(SUPABASE_BUCKET).remove([newKey]).catch(() => {});
    return { status: "failed", reason: `database: ${err.message}` };
  }

  if (newKey !== key) await supabase.storage.from(SUPABASE_BUCKET).remove([key]).catch((e) => console.warn("could not remove old copy", key, e.message));
  return { status: "done", before, after: file.size };
}

async function main() {
  console.log(APPLY ? "APPLY mode - files and database rows will be changed." : "DRY RUN - nothing is changed. Add --apply to really compress.");
  const refs = await collectKeys();
  const keys = [...refs.keys()].slice(0, LIMIT);
  console.log(`${refs.size} stored files found${keys.length < refs.size ? `, processing ${keys.length}` : ""}.`);

  const totals = { done: 0, would: 0, skipped: 0, failed: 0, before: 0, after: 0 };
  let next = 0;
  const worker = async () => {
    while (next < keys.length) {
      const i = next++;
      const key = keys[i];
      let r;
      try { r = await processKey(key, refs.get(key)); } catch (err) { r = { status: "failed", reason: err.message }; }
      totals[r.status] += 1;
      if (r.before && (r.status === "done" || r.status === "would")) { totals.before += r.before; totals.after += r.after; }
      if (r.status === "failed") console.warn(`[${i + 1}/${keys.length}] FAILED ${key}: ${r.reason}`);
      else if (r.status === "done" || r.status === "would") console.log(`[${i + 1}/${keys.length}] ${key}: ${mb(r.before)} MB -> ${mb(r.after)} MB`);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const saved = totals.before - totals.after;
  console.log(`\n${APPLY ? "Compressed" : "Would compress"}: ${totals.done + totals.would} files | skipped: ${totals.skipped} | failed: ${totals.failed}`);
  console.log(`${APPLY ? "Saved" : "Would save"}: ${mb(saved)} MB (${mb(totals.before)} MB -> ${mb(totals.after)} MB)`);
  await prisma.$disconnect();
}

main().catch(async (err) => { console.error(err); await prisma.$disconnect().catch(() => {}); process.exit(1); });
