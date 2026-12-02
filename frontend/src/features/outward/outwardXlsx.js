import { downloadXlsx, buildSingleSheet, fetchDocumentLinks, fetchFileLink } from "../shared/xlsxExport";
import { refTypeLabel, isReceivingDocCategory, docLabel, transportModeLabel, formatMoney, isPlaceholder } from "./outwardHelpers";

const fmtDate = (v) => (v ? new Date(v).toLocaleDateString("en-IN") : "-");
const fmtDateTime = (v) => (v ? new Date(v).toLocaleString("en-IN") : "-");
const val = (v) => (v === null || v === undefined || v === "" ? "-" : v);

// One-sheet Excel of the outward entry with everything the detail page shows at the CURRENT step: Outward
// Information, then Transportation / Dispatch / Receiving / Approval as soon as they have data, then Reference
// Documents, Items (+ serials) and Documents with a clickable link per uploaded file. It follows the same
// visibility rules as the page (ctx), so a role never exports more than it can see on screen.
export async function downloadOutwardXlsx(outward, items, serialsByRow, documents, ctx) {
  const { status, isDirect, showCost, showDispatchInfo, showDocuments, transportSubmitted, received, dispatched, workflow, isSuperAdmin } = ctx;
  const docs = showDocuments ? documents : [];
  const canSeeProof = showCost; // payment proofs are for Sales / Account / Super admin, never the warehouse manager
  const [links, piLink, proofLinks] = await Promise.all([
    fetchDocumentLinks(docs),
    outward.hasPiFile ? fetchFileLink(`/api/outward/${outward.id}/pi-file`) : Promise.resolve(""),
    Promise.all(items.map((item) => (canSeeProof && item.hasProof && item.id ? fetchFileLink(`/api/outward/${outward.id}/items/${item.id}/proof`) : Promise.resolve("")))),
  ]);

  const sections = [];
  // A "label / value" block becomes a table: the labels are the column headings, the values sit in one row below.
  const asColumns = (title, pairs) => ({ title, header: pairs.map(([label]) => label), rows: [pairs.map(([, value]) => value)] });

  // ---- Outward information (always) ----
  sections.push(
    asColumns("Outward Information", [
      ["Dispatch Number", val(outward.outwardNumber)],
      ["Status", val(status)],
      ["Customer", val(outward.customerName)],
      ["Company", val(outward.companyName || outward.warehouse?.company?.name)],
      ["Warehouse", isDirect ? "Dispatch directly (no warehouse)" : val(outward.warehouse?.name)],
      ["Outward Type", val(outward.outwardType)],
      ["PI No.", val(outward.piNumber)],
      ["PI Date", fmtDate(outward.piDate)],
      ["PI Amount", outward.piAmount === null || outward.piAmount === undefined ? "-" : Number(outward.piAmount)],
      ["PI File", outward.hasPiFile ? (piLink ? { text: outward.piFileName || "Open PI file", link: piLink } : "Uploaded (link unavailable)") : "-"],
      ["Ship to - Contact Person", val(outward.shipToContactPerson)],
      ["Ship to - Contact No.", val(outward.shipToContactNo)],
      ["Ship to - Location", val(outward.shipToLocation)],
      ["Bill to - Contact Person", val(outward.billToContactPerson)],
      ["Bill to - Contact No.", val(outward.billToContactNo)],
      ["Bill to - Email", val(outward.billToEmail)],
      ["Dispatch Remarks (Sales)", val(outward.dispatchRemarks)],
      [dispatched ? "Dispatch Date" : "Outward Date", fmtDate(outward.refDocDate)],
      ["Created At", fmtDateTime(outward.createdAt)],
      ["Created By", val(outward.createdBy?.name || outward.createdBy?.email)],
      ...(showDispatchInfo ? [["Remarks", val(outward.remarks)]] : []),
    ])
  );

  // ---- Transportation (once the warehouse manager submitted it) ----
  if (transportSubmitted) {
    sections.push(
      asColumns("Transportation", [
        ["Dispatch Mode", val(outward.dispatchMode)],
        ["Vehicle Type", val(transportModeLabel(outward.transportMode))],
        ["Transporter ID", val(outward.transporterId)],
        ["Transporter Name", val(outward.transporterName)],
        ["Transporter Contact", val(outward.transporterContact)],
        ["Vehicle No.", val(outward.vehicleNumber)],
        ["Driver Name", val(outward.driverName)],
        ["Driver Contact", val(outward.driverContact)],
        ["Submitted By", val(outward.transportSubmittedByName)],
        ["Submitted On", fmtDateTime(outward.transportSubmittedAt)],
      ])
    );
  }

  // ---- Dispatch ----
  if (showDispatchInfo && dispatched) {
    sections.push(
      asColumns("Dispatch", [
        ["Dispatch Mode", isPlaceholder(outward.dispatchMode) ? "-" : outward.dispatchMode],
        ["Vehicle / AWB Number", val(outward.vehicleNumber)],
        ["Driver Name", val(outward.driverName)],
        ["Driver Contact", val(outward.driverContact)],
        ["Dispatched By", val(outward.dispatchedByName)],
        ["Dispatched On", fmtDateTime(outward.dispatchedAt)],
      ])
    );
  }

  // ---- Receiving / delivered ----
  if (dispatched && showDispatchInfo && received) {
    sections.push(
      asColumns("Receiving", [
        ["Receiving Date", fmtDate(outward.receivedDate)],
        ["Receiver Name", val(outward.receiverName)],
        ["Receiver Contact", val(outward.receiverContact)],
        ["Receiving Remarks", val(outward.receivingRemarks)],
        ["Recorded By", val(outward.receivedByName)],
      ])
    );
  }

  // ---- Reference documents ----
  const baseRefs =
    Array.isArray(outward.referenceDocuments) && outward.referenceDocuments.length
      ? outward.referenceDocuments.map((d) => [refTypeLabel(d.refDocType) || "-", val(d.refDocNumber), val(d.ewayBillNumber)])
      : outward.refDocNumber && !isPlaceholder(outward.refDocNumber)
      ? [[refTypeLabel(outward.refDocType) || "-", outward.refDocNumber, val(outward.ewayBillNumber)]]
      : [];
  const receivingRefs = docs.filter((d) => isReceivingDocCategory(d.docCategory)).map((d) => [docLabel(d.docCategory), "-", "-"]);
  if (baseRefs.length || receivingRefs.length) {
    sections.push({ title: "Reference Documents", header: ["Document Type", "Reference No.", "E-way Bill No."], rows: [...baseRefs, ...receivingRefs] });
  }

  // ---- Items (+ serial numbers) ----
  const hasFinal = items.some((i) => i.finalQuantity !== null && i.finalQuantity !== undefined);
  const hasSerials = serialsByRow.some((r) => (r || []).length);
  sections.push({
    title: "Items",
    header: ["#", "Category", "SKU / Model", "Qty", ...(hasFinal ? ["Final Qty"] : []), "UOM", ...(hasSerials ? ["Serial Numbers"] : [])],
    rows: items.map((item, i) => [
      i + 1,
      val(item.category),
      val(item.sku),
      Number(item.quantity || 0),
      ...(hasFinal ? [item.finalQuantity ?? ""] : []),
      val(item.uom),
      ...(hasSerials ? [(serialsByRow[i] || []).map((r) => r.serialNo).join(", ")] : []),
    ]),
  });

  // ---- Payment proof: payment details + the account / approval details, together ----
  if (canSeeProof) {
    const costLabel = { COMPLETED: "Completed", PARTIALLY_COMPLETED: "Partially completed", PENDING: "Pending", ZERO_COST: "₹ 0" };
    const hasApproval = workflow === "REJECTED" || workflow === "ON_HOLD" || Boolean(outward.approvedByName) || dispatched;
    const rejectedOrHold = workflow === "REJECTED" || workflow === "ON_HOLD";
    let paymentRows = items
      .map((item, i) => ({ item, i }))
      .filter(({ item }) => item.paymentStatus || item.utrNumber || item.approvedBy || item.hasProof);
    // No payment details yet but the entry has an approval / rejection / hold: still show it, one row per item.
    if (!paymentRows.length && hasApproval) paymentRows = items.map((item, i) => ({ item, i }));
    if (paymentRows.length) {
      sections.push({
        title: "Payment Proof & Approval",
        header: [
          "#", "Category", "SKU / Model", "Payment Status", "UTR No.", "Payment Proof",
          workflow === "REJECTED" ? "Rejected By" : workflow === "ON_HOLD" ? "Put On Hold By" : "Approved By",
          workflow === "REJECTED" ? "Rejected On" : workflow === "ON_HOLD" ? "Put On Hold On" : "Approved On",
          rejectedOrHold ? "Reason" : "Approval Remarks",
        ],
        rows: paymentRows.map(({ item, i }) => [
          i + 1,
          val(item.category),
          val(item.sku),
          costLabel[item.paymentStatus] || "-",
          val(item.utrNumber),
          proofLinks[i] ? { text: item.proofFileName || "Open proof", link: proofLinks[i] } : item.hasProof ? "Link unavailable" : "-",
          val(item.approvedBy || outward.approvedByName),
          fmtDateTime(outward.approvedAt),
          val(outward.approvalRemarks),
        ]),
      });
    }
  }

  // ---- Documents with links ----
  if (showDocuments) {
    sections.push({
      title: "Documents",
      header: ["Document", "Link", "Uploaded On"],
      rows: docs.map((d, i) => {
        const name = d.fileName || (d.fileKey ? String(d.fileKey).split("/").pop() : "Document");
        return [docLabel(d.docCategory) || d.docCategory || "Document", links[i] ? { text: name, link: links[i] } : `${name} (link unavailable)`, fmtDateTime(d.uploadedAt)];
      }),
    });
  }

  downloadXlsx(outward.outwardNumber || "outward-details", [buildSingleSheet("Outward Details", sections)]);
}
