// Shrinks an uploaded document before it is stored, so inward / outward / transfer
// documents take the minimum space in Supabase storage.
//   - JPG / PNG / WEBP -> auto-rotated, metadata stripped, max 1400px, re-encoded as JPEG (q60, mozjpeg)
//   - PDF              -> embedded JPEG pictures re-encoded smaller (JPEG and Flate/PNG-style, max 1400px, q50) + compact re-save (kept only if smaller)
// Anything that fails or doesn't get smaller is stored exactly as uploaded.
// Needs `sharp` (images) and `pdf-lib` (PDF): npm install sharp pdf-lib
// If a package is missing the file is stored untouched and a warning is logged once.

// Tunable from the backend .env without code changes.
const MAX_SIDE = Number(process.env.COMPRESS_MAX_SIDE) || 1400;
const JPEG_QUALITY = Number(process.env.COMPRESS_JPEG_QUALITY) || 60;
const PDF_IMAGE_QUALITY = Number(process.env.COMPRESS_PDF_IMAGE_QUALITY) || 50;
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

// PNG-style row filters used by PDF /Predictor 10-15 (Flate images).
function unfilterPng(buf, rowBytes, bpp, rows) {
  const out = Buffer.alloc(rows * rowBytes);
  const stride = rowBytes + 1;
  for (let y = 0; y < rows; y += 1) {
    const type = buf[y * stride];
    for (let x = 0; x < rowBytes; x += 1) {
      const raw = buf[y * stride + 1 + x];
      const a = x >= bpp ? out[y * rowBytes + x - bpp] : 0;
      const b = y > 0 ? out[(y - 1) * rowBytes + x] : 0;
      const c = x >= bpp && y > 0 ? out[(y - 1) * rowBytes + x - bpp] : 0;
      let v;
      if (type === 0) v = raw;
      else if (type === 1) v = raw + a;
      else if (type === 2) v = raw + b;
      else if (type === 3) v = raw + ((a + b) >> 1);
      else {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      out[y * rowBytes + x] = v & 255;
    }
  }
  return out;
}

// Re-encodes the pictures inside a PDF (scans / photos) as smaller JPEGs - this is where a PDF's size is.
// Handles JPEG (DCTDecode) pictures and Flate (zlib) RGB / gray pictures, with or without PNG predictors.
async function shrinkPdfImages(doc, pdfLib, sharp) {
  const { PDFName, PDFNumber, PDFArray, PDFRawStream } = pdfLib;
  const { inflateSync } = await import("node:zlib");
  const stats = { images: 0, shrunk: 0, otherFormat: 0 };
  const N = (n) => PDFName.of(n);
  const num = (v) => (v && typeof v.asNumber === "function" ? v.asNumber() : undefined);

  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    try {
      if (!(obj instanceof PDFRawStream)) continue;
      const d = obj.dict;
      if (d.lookup(N("Subtype")) !== N("Image")) continue;
      stats.images += 1;
      let filter = d.lookup(N("Filter"));
      if (filter instanceof PDFArray) filter = filter.size() === 1 ? filter.lookup(0) : null;
      const cs = d.lookup(N("ColorSpace"));
      const channels = cs === N("DeviceRGB") ? 3 : cs === N("DeviceGray") ? 1 : 0;
      const isDct = filter === N("DCTDecode");
      const isFlate = filter === N("FlateDecode");
      if (!channels || !(isDct || isFlate) || d.has(N("Decode")) || d.has(N("Mask")) || d.has(N("ImageMask"))) { stats.otherFormat += 1; continue; }
      const src = Buffer.from(obj.contents);
      if (src.length < 20 * 1024) continue;

      let pipeline;
      if (isDct) {
        pipeline = sharp(src, { failOn: "none" });
      } else {
        const width = num(d.lookup(N("Width"))), height = num(d.lookup(N("Height")));
        if (num(d.lookup(N("BitsPerComponent"))) !== 8 || !width || !height) { stats.otherFormat += 1; continue; }
        let raw = inflateSync(src);
        let parms = d.lookup(N("DecodeParms"));
        if (parms instanceof PDFArray) parms = parms.size() === 1 ? parms.lookup(0) : null;
        const predictor = parms && typeof parms.lookup === "function" ? num(parms.lookup(N("Predictor"))) || 1 : 1;
        if (predictor >= 10) raw = unfilterPng(raw, width * channels, channels, height);
        else if (predictor !== 1) { stats.otherFormat += 1; continue; }
        if (raw.length !== width * height * channels) { stats.otherFormat += 1; continue; }
        pipeline = sharp(raw, { raw: { width, height, channels } });
      }
      const { data, info } = await pipeline
        .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
        .toColourspace(channels === 1 ? "b-w" : "srgb")
        .jpeg({ quality: PDF_IMAGE_QUALITY, mozjpeg: true })
        .toBuffer({ resolveWithObject: true });
      if (data.length >= src.length * 0.9 || info.channels !== channels) continue;
      d.set(N("Width"), PDFNumber.of(info.width));
      d.set(N("Height"), PDFNumber.of(info.height));
      d.set(N("Filter"), N("DCTDecode"));
      d.delete(N("DecodeParms"));
      d.set(N("Length"), PDFNumber.of(data.length));
      obj.contents = new Uint8Array(data);
      stats.shrunk += 1;
    } catch { /* leave this picture as it is */ }
  }
  return stats;
}

async function compressPdf(file) {
  const pdfLib = await load("pdf-lib");
  if (!pdfLib) return null;
  const sharp = await load("sharp");
  const doc = await pdfLib.PDFDocument.load(file.buffer, { updateMetadata: false });
  file.pdfStats = sharp ? await shrinkPdfImages(doc, pdfLib, sharp) : { images: 0, shrunk: 0, otherFormat: 0, noSharp: true };
  const out = Buffer.from(await doc.save({ useObjectStreams: true }));
  return { buffer: out, mimetype: "application/pdf", ext: "pdf" };
}

export async function compressUploadedFile(file) {
  if (!file?.buffer?.length) return file;
  try {
    let result = null;
    if (/^image\/(jpeg|png|webp)$/.test(file.mimetype)) result = await compressImage(file);
    else if (file.mimetype === "application/pdf") result = await compressPdf(file);
    const kb = (n) => `${Math.round(n / 1024)} KB`;
    if (!result) {
      console.log(`[compress] ${file.originalname}: not compressed (${libs.sharp === null || libs["pdf-lib"] === null ? "sharp / pdf-lib not installed" : "unsupported type"})`);
      return file;
    }
    if (result.buffer.length >= file.size * (1 - MIN_SAVING)) {
      const st = file.pdfStats;
      const why = st ? ` - PDF has ${st.images} picture(s), ${st.shrunk} shrunk, ${st.otherFormat} in a format that can't be shrunk` : "";
      console.log(`[compress] ${file.originalname}: already small, kept as uploaded (${kb(file.size)})${why}`);
      return file;
    }
    console.log(`[compress] ${file.originalname}: ${kb(file.size)} -> ${kb(result.buffer.length)}`);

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
