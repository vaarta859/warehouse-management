// Shrinks an uploaded document before it is stored, so inward / outward / transfer
// documents take the minimum space in Supabase storage.
//   - JPG / PNG / WEBP -> auto-rotated, metadata stripped, max 1800px, re-encoded as JPEG (q75, mozjpeg)
//   - PDF              -> embedded JPEG pictures re-encoded smaller (max 1800px, q60) + compact re-save (kept only if smaller)
// Anything that fails or doesn't get smaller is stored exactly as uploaded.
// Needs `sharp` (images) and `pdf-lib` (PDF): npm install sharp pdf-lib
// If a package is missing the file is stored untouched and a warning is logged once.

const MAX_SIDE = 1800;
const JPEG_QUALITY = 75;
const PDF_IMAGE_QUALITY = 60;
const MIN_SAVING = 0.03; // keep the compressed copy only if it is at least 3% smaller

const warned = new Set();
const libs = {};

async function load(name) {
  if (name in libs) return libs[name];
  try {
    const mod = await import(name);
    libs[name] = mod.default || mod;
  } catch {
    libs[name] = null;
    if (!warned.has(name)) {
      warned.add(name);
      console.warn(`[compress] '${name}' is not installed - run npm install ${name}. Files are stored without compression.`);
    }
  }
  return libs[name];
}

async function compressImage(file) {
  const sharp = await load("sharp");
  if (!sharp) return null;
  const out = await sharp(file.buffer, { failOn: "none" })
    .rotate() // apply EXIF orientation before the metadata is dropped
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
    .toBuffer();
  return { buffer: out, mimetype: "image/jpeg", ext: "jpg" };
}

// Re-encodes the JPEG pictures inside a PDF (scans / photos) smaller - this is where a PDF's size is.
async function shrinkPdfImages(doc, pdfLib, sharp) {
  const { PDFName, PDFNumber, PDFRawStream } = pdfLib;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    try {
      if (!(obj instanceof PDFRawStream)) continue;
      const d = obj.dict;
      if (d.get(PDFName.of("Subtype")) !== PDFName.of("Image")) continue;
      if (d.get(PDFName.of("Filter")) !== PDFName.of("DCTDecode")) continue; // plain JPEG data only
      const cs = d.get(PDFName.of("ColorSpace"));
      const channels = cs === PDFName.of("DeviceRGB") ? 3 : cs === PDFName.of("DeviceGray") ? 1 : 0;
      if (!channels) continue; // CMYK / ICC / indexed: leave untouched
      const src = Buffer.from(obj.contents);
      if (src.length < 20 * 1024) continue;
      const { data, info } = await sharp(src, { failOn: "none" })
        .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
        .toColourspace(channels === 1 ? "b-w" : "srgb")
        .jpeg({ quality: PDF_IMAGE_QUALITY, mozjpeg: true })
        .toBuffer({ resolveWithObject: true });
      if (data.length >= src.length * 0.9 || info.channels !== channels) continue;
      d.set(PDFName.of("Width"), PDFNumber.of(info.width));
      d.set(PDFName.of("Height"), PDFNumber.of(info.height));
      d.set(PDFName.of("Length"), PDFNumber.of(data.length));
      obj.contents = new Uint8Array(data);
    } catch { /* leave this picture as it is */ }
  }
}

async function compressPdf(file) {
  const pdfLib = await load("pdf-lib");
  if (!pdfLib) return null;
  const sharp = await load("sharp");
  const doc = await pdfLib.PDFDocument.load(file.buffer, { updateMetadata: false });
  if (sharp) await shrinkPdfImages(doc, pdfLib, sharp);
  const out = Buffer.from(await doc.save({ useObjectStreams: true }));
  return { buffer: out, mimetype: "application/pdf", ext: "pdf" };
}

export async function compressUploadedFile(file) {
  if (!file?.buffer?.length) return file;
  try {
    let result = null;
    if (/^image\/(jpeg|png|webp)$/.test(file.mimetype)) result = await compressImage(file);
    else if (file.mimetype === "application/pdf") result = await compressPdf(file);
    if (!result || result.buffer.length >= file.size * (1 - MIN_SAVING)) return file;

    file.buffer = result.buffer;
    file.size = result.buffer.length;
    file.mimetype = result.mimetype;
    if (result.ext && file.originalname) {
      file.originalname = /\.[^.]+$/.test(file.originalname)
        ? file.originalname.replace(/\.[^.]+$/, `.${result.ext}`)
        : `${file.originalname}.${result.ext}`;
    }
  } catch (err) {
    console.warn("[compress] skipped:", err.message);
  }
  return file;
}

// Express middleware: compresses req.file and every file in req.files (array or fields object).
export async function compressUploads(req, res, next) {
  try {
    const files = [];
    if (req.file) files.push(req.file);
    if (Array.isArray(req.files)) files.push(...req.files);
    else if (req.files && typeof req.files === "object") Object.values(req.files).forEach((list) => files.push(...list));
    await Promise.all(files.map(compressUploadedFile));
  } catch (err) {
    console.warn("[compress] middleware error:", err.message);
  }
  next();
}
