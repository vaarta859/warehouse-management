// -------------------------------------------------
// xlsxExport
//
// Dependency-free Excel (.xlsx) writer, same idea as pdfExport.js (the app has no spreadsheet
// library installed). Builds a real .xlsx (a zip of XML files, stored uncompressed) so Excel
// opens it without a "format does not match extension" warning.
//
// Usage:
//   downloadXlsx("GRN-1", [
//     { name: "Details", rows: [["GRN Number", "GRN-1"]], widths: [24, 40] },
//     { name: "Documents", header: ["Document", "Link"], rows: [["Invoice", { text: "Open", link: "https://..." }]] },
//   ]);
// A cell is a string / number, or { text, link } for a clickable hyperlink.
// -------------------------------------------------
import apiClient from "../../services/apiClient";

const esc = (v) =>
  String(v ?? "")
    // strip characters that are illegal in XML 1.0
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const colName = (i) => {
  let n = i + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};

// style ids (see STYLES_XML): 0 normal, 1 bold header (grey fill), 2 hyperlink, 3 bold label, 4 wrapped text
function cellXml(value, ref, style = 0, links = []) {
  if (value === null || value === undefined || value === "") return style ? `<c r="${ref}" s="${style}"/>` : "";
  if (typeof value === "object" && value.link) {
    // A real Excel hyperlink (not the HYPERLINK() formula, which breaks on links over 255 characters).
    links.push({ ref, url: String(value.link) });
    return `<c r="${ref}" s="2" t="inlineStr"><is><t xml:space="preserve">${esc(value.text || "Open")}</t></is></c>`;
  }
  const raw = typeof value === "object" ? value.text : value;
  if (typeof raw === "number" && Number.isFinite(raw)) return `<c r="${ref}"${style ? ` s="${style}"` : ""}><v>${raw}</v></c>`;
  return `<c r="${ref}" s="${style || 4}" t="inlineStr"><is><t xml:space="preserve">${esc(raw)}</t></is></c>`;
}

function sheetXml({ header, rows = [], widths = [], labelFirstColumn = false }) {
  const all = [];
  const links = [];
  if (header) all.push({ cells: header, style: 1 });
  rows.forEach((r) => all.push(Array.isArray(r) ? { cells: r, style: 0 } : r));
  const colCount = Math.max(1, ...all.map((r) => r.cells.length));
  const cols = Array.from({ length: colCount }, (_, i) => `<col min="${i + 1}" max="${i + 1}" width="${widths[i] || 24}" customWidth="1"/>`).join("");
  const body = all
    .map((r, ri) => {
      const cells = r.cells.map((v, ci) => cellXml(v, `${colName(ci)}${ri + 1}`, r.style || ((labelFirstColumn || r.labelFirst) && ci === 0 ? 3 : 0), links)).join("");
      return `<row r="${ri + 1}">${cells}</row>`;
    })
    .join("");
  const linkXml = links.length ? `<hyperlinks>${links.map((l, i) => `<hyperlink ref="${l.ref}" r:id="rId${i + 1}"/>`).join("")}</hyperlinks>` : "";
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${header ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : ""}<cols>${cols}</cols><sheetData>${body}</sheetData>${linkXml}</worksheet>`;
  const rels = links.length
    ? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${links.map((l, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${esc(l.url)}" TargetMode="External"/>`).join("")}</Relationships>`
    : "";
  return { xml, rels };
}

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><u/><sz val="11"/><color rgb="FF0563C1"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE5E7EB"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

// ---- minimal zip (stored, no compression) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (bytes) => {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function buildZip(files) {
  const enc = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const u16 = (v) => [v & 0xff, (v >>> 8) & 0xff];
  const u32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  files.forEach(({ name, content }) => {
    const nameBytes = enc.encode(name);
    const data = enc.encode(content);
    const crc = crc32(data);
    const local = new Uint8Array([...u32(0x04034b50), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(nameBytes.length), ...u16(0), ...nameBytes]);
    chunks.push(local, data);
    central.push(new Uint8Array([...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(nameBytes.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset), ...nameBytes]));
    offset += local.length + data.length;
  });
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array([...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length), ...u32(centralSize), ...u32(offset), ...u16(0)]);
  return new Blob([...chunks, ...central, end], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}


// Stacks several sections (title, optional header row, rows) into ONE sheet, a blank row between sections.
// section = { title, header?, rows, labelFirst? }  (labelFirst = bold first column, for "label / value" blocks)
export function buildSingleSheet(name, sections, widths = []) {
  const rows = [];
  sections.forEach((sec, i) => {
    if (i) rows.push({ cells: [], style: 0 });
    rows.push({ cells: [sec.title], style: 3 });
    if (sec.header) rows.push({ cells: sec.header, style: 1 });
    sec.rows.forEach((r) => rows.push({ cells: r, style: 0, labelFirst: Boolean(sec.labelFirst) }));
  });
  return { name, rows, widths };
}

const safeSheetName = (name, i) => String(name || `Sheet${i + 1}`).replace(/[\\/?*[\]:]/g, " ").slice(0, 31);

export function downloadXlsx(fileName, sheets) {
  const names = sheets.map((s, i) => safeSheetName(s.name, i));
  const files = [
    { name: "[Content_Types].xml", content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>` },
    { name: "_rels/.rels", content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: "xl/workbook.xml", content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: "xl/styles.xml", content: STYLES_XML },
    ...sheets.flatMap((s, i) => {
      const { xml, rels } = sheetXml(s);
      return [
        { name: `xl/worksheets/sheet${i + 1}.xml`, content: xml },
        ...(rels ? [{ name: `xl/worksheets/_rels/sheet${i + 1}.xml.rels`, content: rels }] : []),
      ];
    }),
  ];
  const blob = buildZip(files);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${String(fileName || "export").replace(/[\\/:*?"<>|]/g, "-")}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Permanent link (never expires) for one file endpoint, e.g. /api/documents/<id>/download or
// /api/outward/<id>/pi-file. The server answers with a path on itself; it is turned into a full address here so
// it works from inside Excel. Returns "" when the link cannot be made, so the rest of the export still works.
export async function fetchFileLink(path) {
  try {
    const { data } = await apiClient.get(path, { params: { permanent: 1 } });
    const url = data?.data?.url || "";
    if (!url) return "";
    if (/^https?:\/\//i.test(url)) return url;
    const base = String(apiClient.defaults.baseURL || window.location.origin).replace(/\/+$/, "");
    return `${base}${url}`;
  } catch {
    return "";
  }
}

// Links for a list of uploaded documents (same order as the list).
export const fetchDocumentLinks = (documents = []) => Promise.all(documents.map((d) => fetchFileLink(`/api/documents/${d.id}/download`)));

