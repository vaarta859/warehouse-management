import { useEffect, useRef, useState } from "react";
import { Mail, Minus, X, Paperclip, Loader2, Save, FileText, Trash2, RotateCcw, Lock, Maximize2 } from "lucide-react";
import apiClient from "../services/apiClient";
import { toast } from "./CenterMessage";
import { openFileUrl } from "../features/shared/fileActions";

/**
 * Floating mail button of the outward list page (bottom right, drag it anywhere with the mouse / finger) -
 * opens a Gmail-style window.
 *
 * Sales / Super admin edit the mail sent to the customer: CC, BCC, subject, body and extra documents.
 * "Save" stores it (one setting for all outward mails). Nothing is sent from here: the mail goes out by itself,
 * with what was saved, when Account submits the documents (invoice uploaded). It goes to each entry's Bill to email.
 */
const POS_KEY = "outwardMailFabPos";
const BTN = 56; // button size in px
const DRAG_THRESHOLD = 5;
const clampPos = (x, y) => ({
  x: Math.min(Math.max(0, x), Math.max(0, window.innerWidth - BTN)),
  y: Math.min(Math.max(0, y), Math.max(0, window.innerHeight - BTN)),
});
const ALLOWED_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 5;

const EMPTY = { cc: "", bcc: "", subject: "", body: "", attachments: [] };
const sizeLabel = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round((bytes || 0) / 1024))} KB`);
const errMessage = (e, fallback) => e?.response?.data?.message || e?.message || fallback;

export default function OutwardMailFab() {
  const role = (() => { try { return JSON.parse(localStorage.getItem("user"))?.role; } catch { return null; } })();
  const allowed = role === "SALES" || role === "SUPER_ADMIN";

  const [open, setOpen] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [newFiles, setNewFiles] = useState([]);       // File objects chosen but not saved yet
  const [info, setInfo] = useState({ defaults: null, fixedAttachments: [], saved: false });
  const [pos, setPos] = useState(() => {
    try {
      const v = JSON.parse(localStorage.getItem(POS_KEY));
      return v && Number.isFinite(v.x) && Number.isFinite(v.y) ? clampPos(v.x, v.y) : null;
    } catch { return null; }
  });
  const drag = useRef(null);
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [dirty, setDirty] = useState(false);
  const fileRef = useRef(null);

  const apply = (data) => {
    const d = data.draft;
    setForm({ cc: d.cc || "", bcc: d.bcc || "", subject: d.subject || "", body: d.body || "", attachments: d.attachments || [] });
    setInfo({ defaults: data.defaults, fixedAttachments: data.fixedAttachments || [], saved: d.saved });
    setShowCc(Boolean(d.cc));
    setShowBcc(Boolean(d.bcc));
    setNewFiles([]);
    setDirty(false);
  };

  const load = async () => {
    setLoading(true);
    try {
      const res = await apiClient.get("/api/outward/mail-settings");
      apply(res.data.data);
      setLoaded(true);
    } catch (e) {
      toast.error(errMessage(e, "Unable to load the mail."));
      setOpen(false);
    } finally {
      setLoading(false);
    }
  };

  // Keep the button on screen when the window is resized.
  useEffect(() => {
    const onResize = () => setPos((p) => (p ? clampPos(p.x, p.y) : p));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  if (!allowed) return null;

  // Drag the button with the mouse / finger; a plain click (almost no movement) opens the mail.
  const onPointerDown = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    drag.current = { startX: e.clientX, startY: e.clientY, offX: e.clientX - rect.left, offY: e.clientY - rect.top, moved: false };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e) => {
    const d = drag.current;
    if (!d) return;
    if (!d.moved && Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < DRAG_THRESHOLD) return;
    d.moved = true;
    setPos(clampPos(e.clientX - d.offX, e.clientY - d.offY));
  };
  const onPointerUp = (e) => {
    const d = drag.current;
    drag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    if (!d) return;
    if (d.moved) {
      setPos((p) => {
        if (p) { try { localStorage.setItem(POS_KEY, JSON.stringify(p)); } catch { /* ignore */ } }
        return p;
      });
    } else {
      openComposer();
    }
  };

  const openComposer = () => {
    setOpen(true);
    setMinimized(false);
    if (!loaded) load();
  };

  const closeComposer = () => {
    if (dirty && !window.confirm("You have unsaved changes in the mail. Close without saving?")) return;
    if (dirty) load();
    setOpen(false);
  };

  const set = (key) => (e) => {
    setForm((f) => ({ ...f, [key]: e.target.value }));
    setDirty(true);
  };

  const pickFiles = (e) => {
    const chosen = Array.from(e.target.files || []);
    e.target.value = "";
    if (!chosen.length) return;
    const room = MAX_FILES - form.attachments.length - newFiles.length;
    const ok = [];
    for (const f of chosen) {
      if (!ALLOWED_TYPES.includes(f.type)) { toast.error(`${f.name}: only PDF, JPG, PNG and WEBP files can be attached.`); continue; }
      if (f.size > MAX_FILE_BYTES) { toast.error(`${f.name} is larger than 10 MB.`); continue; }
      ok.push(f);
    }
    if (ok.length > room) toast.warn(`You can attach at most ${MAX_FILES} extra documents.`);
    if (room > 0 && ok.length) {
      setNewFiles((prev) => [...prev, ...ok.slice(0, room)]);
      setDirty(true);
    }
  };

  const removeSaved = (key) => {
    setForm((f) => ({ ...f, attachments: f.attachments.filter((a) => a.key !== key) }));
    setDirty(true);
  };
  const removeNew = (index) => {
    setNewFiles((prev) => prev.filter((_, i) => i !== index));
    setDirty(true);
  };

  const openSaved = async (file) => {
    try {
      const res = await apiClient.get("/api/outward/mail-settings/file", { params: { key: file.key } });
      openFileUrl(res.data.data.url);
    } catch (e) {
      toast.error(errMessage(e, "Unable to open the file."));
    }
  };

  const resetToDefault = () => {
    if (!info.defaults) return;
    setForm((f) => ({ ...f, subject: info.defaults.subject, body: info.defaults.body }));
    setDirty(true);
  };

  const save = async () => {
    setSaving(true);
    try {
      const fd = new FormData();
      fd.append("payload", JSON.stringify({
        cc: form.cc, bcc: form.bcc, subject: form.subject, body: form.body,
        keepKeys: form.attachments.map((a) => a.key),
      }));
      newFiles.forEach((f) => fd.append("files", f));
      const res = await apiClient.put("/api/outward/mail-settings", fd);
      apply(res.data.data);
      toast.success(res.data.message || "Mail saved.");
    } catch (e) {
      toast.error(errMessage(e, "Unable to save the mail."));
    } finally {
      setSaving(false);
    }
  };

  const inputCls = "w-full bg-transparent py-2 text-sm text-gray-900 outline-none placeholder:text-gray-400";
  const rowCls = "flex items-center gap-2 border-b border-gray-200 px-4";
  const labelCls = "w-12 shrink-0 text-xs font-medium text-gray-500";

  return (
    <>
      {!open && (
        <button
          type="button"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => { drag.current = null; }}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openComposer(); } }}
          style={pos ? { left: pos.x, top: pos.y, touchAction: "none" } : { touchAction: "none" }}
          title="Edit the mail sent to the customer (drag to move)"
          aria-label="Edit mail"
          className={`fixed z-40 flex h-14 w-14 cursor-grab select-none items-center justify-center rounded-full bg-red-600 text-white shadow-lg transition-colors hover:bg-red-700 focus:outline-none focus:ring-4 focus:ring-red-200 active:cursor-grabbing ${pos ? "" : "bottom-5 right-5"}`}
        >
          <Mail size={24} className="pointer-events-none" />
          {info.saved && <span className="pointer-events-none absolute right-1 top-1 h-3 w-3 rounded-full border-2 border-white bg-green-500" />}
        </button>
      )}

      {open && (
        <div className="fixed inset-x-0 bottom-0 z-50 flex max-h-[90dvh] flex-col overflow-hidden rounded-t-xl border border-gray-300 bg-white shadow-2xl sm:inset-x-auto sm:bottom-5 sm:right-5 sm:w-[560px] sm:rounded-xl">
          <div className="flex items-center justify-between bg-gray-900 px-4 py-2.5 text-white">
            <button type="button" onClick={() => setMinimized((m) => !m)} className="flex min-w-0 flex-1 items-center gap-2 text-left text-sm font-medium">
              <Mail size={16} />
              <span className="truncate">{form.subject || "Mail to customer"}</span>
            </button>
            <div className="flex items-center gap-1">
              <button type="button" onClick={() => setMinimized((m) => !m)} className="rounded p-1 hover:bg-white/15" aria-label={minimized ? "Expand" : "Minimize"}>
                {minimized ? <Maximize2 size={16} /> : <Minus size={16} />}
              </button>
              <button type="button" onClick={closeComposer} className="rounded p-1 hover:bg-white/15" aria-label="Close"><X size={16} /></button>
            </div>
          </div>

          {!minimized && (
            loading ? (
              <div className="flex items-center justify-center gap-2 p-10 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Loading mail...</div>
            ) : (
              <>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <div className={rowCls}>
                    <span className={labelCls}>To</span>
                    <span className="flex-1 py-2 text-sm text-gray-400">Customer's Bill to email (of each entry)</span>
                    <div className="flex shrink-0 gap-2 text-xs font-medium text-gray-500">
                      {!showCc && <button type="button" onClick={() => setShowCc(true)} className="hover:text-gray-900 hover:underline">Cc</button>}
                      {!showBcc && <button type="button" onClick={() => setShowBcc(true)} className="hover:text-gray-900 hover:underline">Bcc</button>}
                    </div>
                  </div>
                  {showCc && (
                    <div className={rowCls}>
                      <span className={labelCls}>Cc</span>
                      <input value={form.cc} onChange={set("cc")} placeholder="Add CC emails" className={inputCls} />
                    </div>
                  )}
                  {showBcc && (
                    <div className={rowCls}>
                      <span className={labelCls}>Bcc</span>
                      <input value={form.bcc} onChange={set("bcc")} placeholder="Add BCC emails" className={inputCls} />
                    </div>
                  )}
                  <div className={rowCls}>
                    <span className={labelCls}>Subject</span>
                    <input value={form.subject} onChange={set("subject")} placeholder="Subject" className={inputCls} />
                  </div>

                  <textarea
                    value={form.body}
                    onChange={set("body")}
                    placeholder="Write the mail..."
                    rows={12}
                    className="block w-full resize-none px-4 py-3 text-sm leading-relaxed text-gray-900 outline-none placeholder:text-gray-400"
                  />

                  <div className="space-y-2 border-t border-gray-200 bg-gray-50 px-4 py-3">
                    <p className="text-xs font-medium text-gray-500">Attachments</p>
                    <div className="flex flex-wrap gap-2">
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-gray-200 bg-white px-3 py-1 text-xs text-gray-600">
                        <FileText size={13} /> Invoice (added automatically)
                      </span>
                      {info.fixedAttachments.map((name) => (
                        <span key={name} className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-gray-200 bg-white px-3 py-1 text-xs text-gray-600">
                          <Lock size={12} /> <span className="truncate">{name}</span>
                        </span>
                      ))}
                      {form.attachments.map((a) => (
                        <span key={a.key} className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-blue-200 bg-blue-50 py-1 pl-3 pr-1.5 text-xs text-blue-800">
                          <button type="button" onClick={() => openSaved(a)} className="inline-flex min-w-0 items-center gap-1.5 hover:underline">
                            <Paperclip size={13} /> <span className="truncate">{a.name}</span> <span className="text-blue-500">{sizeLabel(a.size)}</span>
                          </button>
                          <button type="button" onClick={() => removeSaved(a.key)} className="rounded-full p-0.5 hover:bg-blue-100" aria-label={`Remove ${a.name}`}><X size={13} /></button>
                        </span>
                      ))}
                      {newFiles.map((f, i) => (
                        <span key={`${f.name}-${i}`} className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 py-1 pl-3 pr-1.5 text-xs text-amber-800">
                          <Paperclip size={13} /> <span className="truncate">{f.name}</span> <span className="text-amber-600">{sizeLabel(f.size)}</span>
                          <button type="button" onClick={() => removeNew(i)} className="rounded-full p-0.5 hover:bg-amber-100" aria-label={`Remove ${f.name}`}><Trash2 size={13} /></button>
                        </span>
                      ))}
                    </div>
                    <p className="text-[11px] text-gray-400">Yellow files are added when you press Save. Every attachment goes with the mail.</p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-gray-200 px-4 py-3">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={save}
                      disabled={saving || (!dirty && info.saved)}
                      className="inline-flex items-center gap-2 rounded-full bg-blue-600 px-5 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {saving ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />} Save
                    </button>
                    <input ref={fileRef} type="file" accept="application/pdf,image/jpeg,image/png,image/webp" multiple hidden onChange={pickFiles} />
                    <button type="button" onClick={() => fileRef.current?.click()} className="inline-flex items-center gap-1.5 rounded-full border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
                      <Paperclip size={15} /> Add documents
                    </button>
                    <button type="button" onClick={resetToDefault} title="Back to the default mail" className="rounded-full p-2 text-gray-500 hover:bg-gray-100" aria-label="Reset to default"><RotateCcw size={16} /></button>
                  </div>
                  <p className="text-[11px] text-gray-500">
                    Sent automatically after the documents are submitted
                  </p>
                </div>
              </>
            )
          )}
        </div>
      )}
    </>
  );
}
