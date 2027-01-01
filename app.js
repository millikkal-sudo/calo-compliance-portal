// ── Supabase ──────────────────────────────────────────────────────────────────
const SUPABASE_URL  = "https://iflquskysqchhbywvmow.supabase.co";
const SUPABASE_ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImlmbHF1c2t5c3FjaGhieXd2bW93Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODE4NjM3ODIsImV4cCI6MjA5NzQzOTc4Mn0.FFcd80AqZ8hpyi-Bs_rPnCNZNp075YqBYM1yAYeyGUw";
const sb = supabase.createClient(SUPABASE_URL, SUPABASE_ANON);

// -- Constants ---------------------------------------------------------------
const SUPABASE_BUCKET = "certificates";
const MAX_FILE_BYTES  = 5 * 1024 * 1024;

const MARKET_CONFIG = {
  UAE: {
    certificates: {
      bfs: { label: "BFS", fullName: "Basic Food Safety",        validYears: 2 },
      ohc: { label: "OHC", fullName: "Occupational Health Card", validYears: 1 },
      fsc: { label: "FSC", fullName: "Fire Safety Certificate",  validYears: 2 },
      fac: { label: "FAC", fullName: "First Aid Certificate",    validYears: 2 },
      pic: { label: "PIC", fullName: "Person In Charge",         validYears: 5 },
    },
    sectionSuffix:  { bfs: "Bfs", ohc: "Ohc", fsc: "Fsc", fac: "Fac", pic: "Pic" },
    certGroups:     [["bfs","ohc"], ["fsc"], ["fac"], ["pic"]], // PIC: only the people you add
    gates:          { ohc: "eid" },  // OHC only after the Emirates ID is confirmed
    navLabel:       "UAE Kitchen",
  },
  Qatar: {
    certificates: {
      fh: { label: "FH",  fullName: "Food Handler Certificate", validYears: 1 },
      fa: { label: "FA",  fullName: "First Aid Certificate",    validYears: 1 },
      fs: { label: "FS",  fullName: "Fire Safety Certificate",  validYears: 1 },
    },
    sectionSuffix:  { fh: "Fh", fa: "Fa", fs: "Fs" },
    certGroups:     [["fh"], ["fa"], ["fs"]],
    navLabel:       "Qatar Kitchen",
  },
};

function getCertGroup(type) {
  const cfg = MARKET_CONFIG[MARKET];
  if (!cfg) return [type];
  const group = cfg.certGroups.find(g => g.includes(type));
  return group || [type];
}
function empBelongsInSection(emp, type) {
  const group = getCertGroup(type);
  return group.some(t => {
    const cert = emp.certificates && emp.certificates[t];
    if (cert && (cert.issueDate || cert.expiryDate || cert.file || cert.scheduledDate)) return true;
    if (emp._certPresence && emp._certPresence.has(t)) return true;
    return false;
  });
}

let MARKET = null, CERTIFICATES = {}, CERT_TYPES = [], SECTION_SUFFIX = {}, LINKED_TYPES = [], UNIVERSAL_TYPES = [];
const EDITOR_EMAILS = [];
// Only these people can confirm a new joiner's Emirates ID (moves them into OHC)
const EID_CONFIRMERS = ["m.illikkal@calo.app", "j.swamy@calo.app"];
const canConfirmEid = () => Boolean(session && EID_CONFIRMERS.includes((session.email || "").toLowerCase()));
const isGated = (type) => Boolean(MARKET_CONFIG[MARKET] && MARKET_CONFIG[MARKET].gates && MARKET_CONFIG[MARKET].gates[type]);
const OPS_EMAILS    = [];

function applyMarket(market) {
  MARKET          = market;
  const cfg       = MARKET_CONFIG[market] || MARKET_CONFIG.UAE;
  CERTIFICATES    = cfg.certificates;
  CERT_TYPES      = Object.keys(CERTIFICATES);
  SECTION_SUFFIX  = cfg.sectionSuffix;
  LINKED_TYPES    = [];
  UNIVERSAL_TYPES = [];
  document.querySelectorAll(".market-label").forEach(function(el) { el.textContent = cfg.navLabel; });
  document.title = "Calo Compliance Portal";
  document.querySelectorAll(".nav-tab[data-view]").forEach(function(tab) {
    var view = tab.dataset.view;
    if (view === "dashboard" || view === "requests") { tab.classList.remove("hidden"); return; }
    tab.classList.toggle("hidden", CERT_TYPES.indexOf(view) === -1);
  });
  document.querySelectorAll(".view[id]").forEach(function(v) {
    var id = v.id;
    if (id === "dashboard" || id === "requests") { v.classList.remove("cert-view-hidden"); return; }
    CERT_TYPES.indexOf(id) !== -1 ? v.classList.remove("cert-view-hidden") : v.classList.add("cert-view-hidden");
  });
  ["bfs","ohc","fsc","fac","pic","fh","fa","fs"].forEach(function(t) {
    var p = document.getElementById(t + "Overview");
    if (p) p.classList.toggle("cert-view-hidden", CERT_TYPES.indexOf(t) === -1);
  });
}

function hasCertData(emp, type) {
  var r = (emp.certificates && emp.certificates[type]) || {};
  return Boolean(r.issueDate || r.expiryDate || r.file || r.scheduledDate);
}
function certApplies(emp, type) {
  if (isGated(type) && (emp.ohcNotNeeded || !emp.eidConfirmed)) return false; // marked "no need", or waiting for Emirates ID
  return empBelongsInSection(emp, type);
}
// New joiners in the same list (BFS) who are still waiting for their Emirates ID
function eidPending(type) {
  return state.employees.filter(e => !e.eidConfirmed && !e.ohcNotNeeded && empBelongsInSection(e, type));
}
const defaultSettings = { reminderDays: 30, managerEmail: "" };

// ── State ─────────────────────────────────────────────────────────────────────
let state     = { employees: [], settings: { ...defaultSettings }, slots: [] };
let session   = null;
let isEditor  = false;
let isOps     = false;
const canSchedule = () => isEditor; // HR books renewals; ops share dates in Slack

// ── DOM refs ──────────────────────────────────────────────────────────────────
const loginView         = document.getElementById("loginView");
const appShell          = document.getElementById("appShell");
const toast             = document.getElementById("toast");
const views             = document.querySelectorAll(".view");
const tabs              = document.querySelectorAll(".nav-tab");
const syncStatus        = document.getElementById("syncStatus");
const syncLabel         = document.getElementById("syncLabel");

// ── Login ─────────────────────────────────────────────────────────────────────
document.getElementById("loginForm").addEventListener("submit", async e => {
  e.preventDefault();
  const email    = document.getElementById("loginEmail").value.trim().toLowerCase();
  const password = document.getElementById("loginPassword").value;
  const errEl    = document.getElementById("loginError");
  const btn      = document.getElementById("loginSubmitBtn");
  errEl.classList.add("hidden");
  btn.textContent = "Signing in…"; btn.disabled = true;
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  btn.textContent = "Sign in"; btn.disabled = false;
  if (error) { errEl.textContent = error.message; errEl.classList.remove("hidden"); return; }
  const user = data.session?.user ?? data.user;
  if (user) await onSignIn(user);
});

document.getElementById("togglePw").addEventListener("click", () => {
  const pw = document.getElementById("loginPassword");
  pw.type = pw.type === "password" ? "text" : "password";
});

async function onSignIn(user) {
  session = user;
  var market = "UAE", role = null;
  try {
    var timeoutP = new Promise(function(res) { setTimeout(function() { res({data:null}); }, 3000); });
    // Fetch ALL roles for this user so global_admin + market admin can coexist
    var queryP = sb.from("user_roles").select("market, role").eq("user_id", user.id);
    var result = await Promise.race([queryP, timeoutP]);
    var rows   = (result && result.data) ? result.data : [];
    // Prefer the most specific role: market admin > global_admin > viewer
    var globalRow = rows.find(function(r) { return r.role === "global_admin"; });
    var adminRow  = rows.find(function(r) { return r.role === "admin"; });
    var viewerRow = rows.find(function(r) { return r.role === "viewer"; });
    if (adminRow)  { market = adminRow.market;  role = "admin"; }
    else if (globalRow) { market = "UAE"; role = "global_admin"; }
    else if (viewerRow) { market = viewerRow.market; role = "viewer"; }
  } catch(e) {}
  // global_admin gets full edit access on their market
  isEditor = (role === "admin" || role === "global_admin");
  isOps    = (role === "viewer");
  applyMarket(market);
  setSyncState("syncing");
  await loadFromSupabase();
  render();
  showToast(`Welcome, ${user.email.split("@")[0]}!`);
}

// ── Sign out ──────────────────────────────────────────────────────────────────
document.getElementById("signOutButton").addEventListener("click", async () => {
  await sb.auth.signOut();
  session = null; isEditor = false; isOps = false;
  state = { employees: [], settings: { ...defaultSettings } };
  render();
});

// ── Supabase: load ────────────────────────────────────────────────────────────
async function loadFromSupabase() {
  try {
    // Department list lives in the database (falls back to the page's built-in list if the table isn't there yet)
    try {
      const { data: deps, error: de } = await sb.from("departments").select("name,sort").eq("market", MARKET).order("sort", { ascending: true }).order("name", { ascending: true });
      state.departments = !de && deps && deps.length ? deps.map(d => d.name) : null;
    } catch (e) { state.departments = null; }
    const [{ data: emps, error: e1 }, { data: certs, error: e2 }, { data: cfg }, { data: slots }] = await Promise.all([
      sb.from("employees").select("*").eq("market", MARKET).order("created_at", { ascending: false }),
      sb.from("certificates").select("id,employee_id,type,issue_date,expiry_date,file_name,file_path,scheduled_date,schedule_note,scheduled_time").eq("market", MARKET)
        .then(r => r.error ? sb.from("certificates").select("id,employee_id,type,issue_date,expiry_date,file_name,file_path,scheduled_date,schedule_note").eq("market", MARKET) : (state.hasSchedTime = true, r)),
      sb.from("settings").select("*").eq("market", MARKET).single(),
      sb.from("schedule_slots").select("*").eq("market", MARKET).order("slot_date", { ascending: true }),
    ]);
    if (e1) throw e1;
    if (e2) throw e2;

    const empCertPresence = {};
    (certs || []).forEach(c => {
      if (!empCertPresence[c.employee_id]) empCertPresence[c.employee_id] = new Set();
      empCertPresence[c.employee_id].add(c.type);
    });
    state.employees = (emps || []).map(emp => {
      const ec = (certs || []).filter(c => c.employee_id === emp.id);
      const certificates = {}, _certIds = {};
      const allTypes = Object.keys(Object.assign({}, MARKET_CONFIG.UAE.certificates, MARKET_CONFIG.Qatar.certificates));
      allTypes.forEach(t => {
        const c = ec.find(x => x.type === t) || {};
        certificates[t] = c.id ? { issueDate: c.issue_date||"", expiryDate: c.expiry_date||"",
                                   scheduledDate: c.scheduled_date||"", scheduleNote: c.schedule_note||"", scheduledTime: c.scheduled_time||"",
                                   file: c.file_name ? { name: c.file_name, filePath: c.file_path, dataUrl: null } : null } : {};
        _certIds[t] = c.id || null;
      });
      return {
        id: emp.id, name: emp.name, employeeId: emp.employee_id,
        department: emp.department, createdAt: emp.created_at, updatedAt: emp.updated_at,
        certificates, _certIds,
        _certPresence: empCertPresence[emp.id] || new Set(),
        eidConfirmed: emp.eid_confirmed === undefined || emp.eid_confirmed === null ? true : Boolean(emp.eid_confirmed),
        ohcNotNeeded: Boolean(emp.ohc_not_needed),
        eidConfirmedAt: emp.eid_confirmed_at || "",
      };
    });
    state.settings = cfg ? { reminderDays: cfg.reminder_days, managerEmail: cfg.manager_email||"" } : { ...defaultSettings };
    state.slots = (slots || []).map(s => ({ id: s.id, date: s.slot_date, label: s.label||"", capacity: s.capacity ?? 15 }));
    setSyncState("idle");
  } catch(err) {
    console.error("loadFromSupabase:", err);
    setSyncState("error");
    showToast("Could not load data -- check connection.");
  }
}

// ── Supabase: write helpers ───────────────────────────────────────────────────

// Returns the DB id of the upserted employee
// Uses employee_id (the text code like CK-1024) as conflict key so
// employees added before Supabase existed get correctly matched/updated
async function upsertEmployee(emp) {
  const { data, error } = await sb.from("employees").upsert(
    { id: emp.id, name: emp.name, employee_id: emp.employeeId, department: emp.department, market: MARKET, updated_at: new Date().toISOString() },
    { onConflict: "employee_id" }   // match on the unique text code, not UUID
  ).select("id").single();
  if (error) throw error;
  // Sync the real DB id back into state so cert saves use the right FK
  if (data.id !== emp.id) {
    const inState = state.employees.find(x => x.employeeId === emp.employeeId);
    if (inState) inState.id = data.id;
  }
  return data.id;
}

// Returns the cert row id so callers can update _certIds
// empStateId = the id stored in state (may be a local UUID not yet in DB)
// We resolve the real DB employee id via employee_id code before inserting
// Confirm a new joiner's Emirates ID and move them into the OHC list
async function confirmEid(empId, auto, ohcAvailable) {
  const emp = state.employees.find(x => x.id === empId);
  if (!emp || emp.eidConfirmed) return;
  if (!auto && !canConfirmEid()) { showToast("Only HSE can confirm Emirates ID."); return; }
  const by = auto ? "auto: has OHC" : ohcAvailable ? `auto: OHC available (${(session && session.email) || ""})` : (session && session.email) || "";
  const { error } = await sb.from("employees").update({ eid_confirmed: true, eid_confirmed_at: new Date().toISOString(), eid_confirmed_by: by }).eq("id", emp.id);
  if (error) throw error;
  emp.eidConfirmed = true; emp.eidConfirmedAt = new Date().toISOString();
  // Make sure they have an OHC row so they show in the OHC register as Missing
  const gated = Object.keys((MARKET_CONFIG[MARKET] && MARKET_CONFIG[MARKET].gates) || {});
  for (const t of gated) {
    if (!(emp._certPresence && emp._certPresence.has(t)) && !hasCertData(emp, t)) {
      const id = await upsertCertificate(emp.id, t, {}, emp._certIds && emp._certIds[t]);
      if (!emp._certIds) emp._certIds = {}; emp._certIds[t] = id;
      if (emp._certPresence) emp._certPresence.add(t);
    }
  }
  if (auto || ohcAvailable) return "";
  // Ask the supervisors on Slack to pick an OHC slot
  try {
    const { data } = await sb.auth.getSession();
    const token = data && data.session && data.session.access_token;
    const r = await fetch("/api/ohc-request", { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ employeeId: emp.id }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return ` Slack request failed (${j.error || r.status}); it will retry at 9am.`;
    return j.status && j.status.startsWith("sent") ? " Supervisors asked on Slack to book the OHC." : (j.status ? ` Slack: ${j.status}.` : "");
  } catch (e) { return " Slack request failed; it will retry at 9am."; }
}

async function upsertCertificate(empStateId, type, cert, existingCertId) {
  // Look up the real DB row id using the unique employee_id code
  const emp = state.employees.find(x => x.id === empStateId);
  if (!emp) throw new Error(`Employee not found in state: ${empStateId}`);

  // Get the real Supabase row id by employee_id code (the unique text id like CK-1024)
  const { data: empRow, error: empErr } = await sb
    .from("employees")
    .select("id")
    .eq("employee_id", emp.employeeId)
    .single();
  if (empErr || !empRow) throw new Error(`Employee "${emp.employeeId}" not found in database. Please save the employee first.`);

  const realEmpId = empRow.id;

  // Also update the in-state id to match DB so future calls are instant
  if (emp.id !== realEmpId) {
    emp.id = realEmpId;
    if (!emp._certIds) emp._certIds = {};
  }

  const payload = {
    employee_id: realEmpId, type, market: MARKET,
    issue_date:     cert.issueDate     || null,
    expiry_date:    cert.expiryDate    || null,
    file_name:      cert.file?.name     || null,
    file_path:      cert.file?.filePath || null,
    scheduled_date: cert.scheduledDate || null,
    ...(state.hasSchedTime ? { scheduled_time: cert.scheduledTime || null } : {}),
    schedule_note:  cert.scheduleNote  || null,
    updated_at:     new Date().toISOString(),
  };
  if (existingCertId) payload.id = existingCertId;
  const { data, error } = await sb.from("certificates")
    .upsert(payload, { onConflict: "employee_id,type" })
    .select("id").single();
  if (error) throw error;
  // An OHC date or file proves the Emirates ID exists
  if (isGated(type) && (cert.issueDate || cert.file) && !emp.eidConfirmed) { try { await confirmEid(emp.id, true); renderAll(); } catch (e) { console.warn("eid auto-confirm", e); } }
  return data.id;
}

// Upload file to Supabase Storage -- returns { filePath, publicUrl } or throws
// empCode = the text employee ID like "CK-1024" -- used as folder name in storage
// so paths are stable and human-readable regardless of DB UUID changes
async function uploadFileToStorage(empCode, type, file) {
  if (file.size > MAX_FILE_BYTES) throw new Error(`File too large (max 5 MB). "${file.name}" is ${(file.size/1024/1024).toFixed(1)} MB.`);
  const ext      = file.name.split(".").pop().toLowerCase();
  const filePath = `${MARKET}/${empCode}/${type}/${Date.now()}.${ext}`;
  const { error } = await sb.storage.from(SUPABASE_BUCKET).upload(filePath, file, { upsert: true, contentType: file.type });
  if (error) throw error;
  const { data: { publicUrl } } = sb.storage.from(SUPABASE_BUCKET).getPublicUrl(filePath);
  return { filePath, publicUrl };
}

// Delete old storage file if it exists
async function deleteStorageFile(filePath) {
  if (!filePath) return;
  await sb.storage.from(SUPABASE_BUCKET).remove([filePath]).catch(console.warn);
}

async function deleteEmployeeFromDb(id)     { const { error } = await sb.from("employees").delete().eq("id", id); if (error) throw error; }
async function deleteCertFromDb(empId, type){ const { error } = await sb.from("certificates").delete().eq("employee_id", empId).eq("type", type); if (error) throw error; }
async function saveSettingsToDb(s)          { const { error } = await sb.from("settings").upsert({ market: MARKET, manager_email: s.managerEmail, reminder_days: s.reminderDays }, { onConflict:"market" }); if (error) throw error; }

// ── Sync indicator ────────────────────────────────────────────────────────────
function setSyncState(s) {
  syncStatus.className = "sync-status sync-" + s;
  syncLabel.textContent = s === "syncing" ? "Saving…" : s === "error" ? "Save failed" : "Saved";
}

// ── readCertFile -- reads File object, uploads to Storage, returns cert file obj ─
// empCode = text employee ID like "CK-1024" used as storage folder
async function readCertFile(file, empCode, type) {
  if (!file) return null;
  if (file.type !== "application/pdf" && !file.type.startsWith("image/")) { showToast("Upload a PDF or image."); throw new Error("bad type"); }
  if (file.size > MAX_FILE_BYTES) { showToast(`File too large -- max 5 MB.`); throw new Error("too large"); }

  // Always get a local dataUrl for immediate preview
  const dataUrl = await toDataUrl(file);

  // Upload to Supabase Storage using the text employee code as folder
  let filePath = null;
  if (isEditor && empCode) {
    const result = await uploadFileToStorage(empCode, type, file);
    filePath = result.filePath;
  }
  return { name: file.name, type: file.type, size: file.size, dataUrl, filePath, uploadedAt: new Date().toISOString() };
}

// ── fileLink -- renders a download/view link ───────────────────────────────────
function fileLink(f) {
  if (!f) return '<span class="muted">--</span>';
  // Prefer public Storage URL, fall back to dataUrl (local session only)
  const href = f.filePath
    ? sb.storage.from(SUPABASE_BUCKET).getPublicUrl(f.filePath).data.publicUrl
    : f.dataUrl;
  if (!href) return `<span class="muted" title="File recorded but not yet loaded">${escHtml(f.name)}</span>`;
  return `<a class="table-link" href="${href}" target="_blank" rel="noopener">${escHtml(f.name)}</a>`;
}

// ── Tab navigation ─────────────────────────────────────────────────────────────
tabs.forEach(tab => tab.addEventListener("click", () => {
  document.querySelectorAll(".nav-tab").forEach(t => t.classList.toggle("active", t === tab));
  document.querySelectorAll(".view").forEach(v => v.classList.toggle("active-view", v.id === tab.dataset.view));
}));
function showView(id) {
  document.querySelectorAll(".nav-tab").forEach(t => t.classList.toggle("active", t.dataset.view === id));
  document.querySelectorAll(".view").forEach(v => v.classList.toggle("active-view", v.id === id));
  if (id === "requests") loadSlackRequests();
}

// ── Cert upload modal ─────────────────────────────────────────────────────────
const certUploadModal     = document.getElementById("certUploadModal");
const certUploadModalForm = document.getElementById("certUploadModalForm");

function openCertModal(empId, type) {
  const emp = state.employees.find(x => x.id === empId); if (!emp) return;
  document.getElementById("certUploadModalTitle").textContent = `Upload ${CERTIFICATES[type].label} - ${emp.name}`;
  certUploadModalForm.elements.employeeId.value = empId;
  certUploadModalForm.elements.type.value       = type;
  certUploadModalForm.elements.issueDate.value  = emp.certificates[type]?.issueDate  || "";
  certUploadModalForm.elements.expiryDate.value = emp.certificates[type]?.expiryDate || "";
  certUploadModalForm.elements.file.value = "";
  certUploadModal.classList.remove("hidden");
}
function closeCertModal() { certUploadModal.classList.add("hidden"); certUploadModalForm.reset(); }
document.getElementById("certUploadModalClose").addEventListener("click", closeCertModal);
document.getElementById("certUploadModalCancel").addEventListener("click", closeCertModal);
certUploadModal.addEventListener("click", e => { if (e.target === certUploadModal) closeCertModal(); });
certUploadModalForm.elements.issueDate.addEventListener("change", e => {
  const type = certUploadModalForm.elements.type.value;
  if (e.target.value && type) certUploadModalForm.elements.expiryDate.value = calcExpiry(e.target.value, CERTIFICATES[type].validYears);
});
certUploadModalForm.addEventListener("submit", async e => {
  e.preventDefault();
  const d    = formData(e.currentTarget);
  const emp  = state.employees.find(x => x.id === d.employeeId); if (!emp) return;
  const type = d.type;
  const file = e.currentTarget.elements.file.files[0];
  const prev = emp.certificates[type] || {};
  setSyncState("syncing");
  try {
    // Delete old storage file if replacing
    if (file && prev.file?.filePath) await deleteStorageFile(prev.file.filePath);
    const uploaded = file ? await readCertFile(file, emp.employeeId, type) : prev.file || null;
    const certData = {
      issueDate:  d.issueDate  || prev.issueDate  || "",
      expiryDate: d.expiryDate || prev.expiryDate || (d.issueDate ? calcExpiry(d.issueDate, CERTIFICATES[type].validYears) : ""),
      file: uploaded,
    };
    emp.certificates[type] = certData;
    // FIX BUG1: await the upsert immediately (no debounce for file ops), update _certIds
    const certId = await upsertCertificate(emp.id, type, certData, emp._certIds?.[type]);
    if (!emp._certIds) emp._certIds = {};
    emp._certIds[type] = certId;
    setSyncState("idle");
    closeCertModal(); renderAll();
    showToast(`${CERTIFICATES[type].label} saved for ${emp.name}.`);
  } catch(err) {
    console.error(err); setSyncState("error");
    showToast(`Save failed: ${err.message}`);
  }
});

// ── Schedule slots helpers ─────────────────────────────────────────────────────
function slotBookedCount(date) {
  // How many certificates (BFS + OHC) are scheduled on this date
  return getCertSummaries().filter(s => s.scheduledDate === date).length;
}
function upcomingSlots() {
  const today = new Date(); today.setHours(0,0,0,0);
  return state.slots.filter(sl => new Date(`${sl.date}T00:00:00`) >= today);
}

// ── Schedule modal ────────────────────────────────────────────────────────────
const scheduleModal     = document.getElementById("scheduleModal");
const scheduleModalForm = document.getElementById("scheduleModalForm");

// ── Bulk schedule state ───────────────────────────────────────────────────────
let bulkSelectedEmpIds = new Set(); // employee ids selected for bulk scheduling

function toggleBulkSelect(empId, checked, el) {
  checked ? bulkSelectedEmpIds.add(empId) : bulkSelectedEmpIds.delete(empId);
  if (el && el.closest) { const tr = el.closest("tr"); if (tr) tr.classList.toggle("bulk-selected-row", checked); }
  updateBulkScheduleBar();
}

function toggleSelectAll(type, checked) {
  const sfx  = Object.assign({}, MARKET_CONFIG.UAE.sectionSuffix, MARKET_CONFIG.Qatar.sectionSuffix)[type];
  const q    = document.getElementById("employeeSearch" + sfx).value.trim().toLowerCase();
  const dept = document.getElementById("employeeDepartmentFilter" + sfx).value;
  const stat = document.getElementById("employeeStatusFilter" + sfx).value;
  const visible = state.employees.filter(e => {
    if (!certApplies(e, type)) return false;
    const s = getCertSummary(e, type);
    return [e.name, e.employeeId, e.department].join(" ").toLowerCase().includes(q)
      && (dept === "all" || e.department === dept)
      && (stat === "all" || (stat === "Expiring" ? (s.status === "Expiring in 30 Days" || s.status === "Expiring in 90 Days") : s.status === stat));
  });
  visible.forEach(e => checked ? bulkSelectedEmpIds.add(e.id) : bulkSelectedEmpIds.delete(e.id));
  updateBulkScheduleBar();
  renderSectionRows(type); // re-render to update checkboxes
}

function updateBulkScheduleBar() {
  const count = bulkSelectedEmpIds.size;
  document.querySelectorAll(".bulk-schedule-bar").forEach(bar => {
    bar.classList.toggle("hidden", count === 0);
    bar.querySelector(".bulk-count").textContent = count + " employee" + (count !== 1 ? "s" : "") + " selected";
  });
  // Update select-all checkboxes
  CERT_TYPES.forEach(type => {
    const sfx = Object.assign({}, MARKET_CONFIG.UAE.sectionSuffix, MARKET_CONFIG.Qatar.sectionSuffix)[type];
    const allChk = document.getElementById("selectAll" + sfx);
    if (!allChk) return;
    const visibleEmps = state.employees.filter(e => certApplies(e, type));
    const allSelected = visibleEmps.length > 0 && visibleEmps.every(e => bulkSelectedEmpIds.has(e.id));
    allChk.checked = allSelected;
    allChk.indeterminate = !allSelected && visibleEmps.some(e => bulkSelectedEmpIds.has(e.id));
  });
}

function openBulkScheduleModal() {
  if (!bulkSelectedEmpIds.size) return;
  const modal = document.getElementById("bulkScheduleModal");
  const form  = document.getElementById("bulkScheduleForm");
  const names = [...bulkSelectedEmpIds].map(id => {
    const emp = state.employees.find(e => e.id === id);
    return emp ? escHtml(emp.name) : "";
  }).filter(Boolean);
  document.getElementById("bulkScheduleNames").innerHTML =
    names.slice(0, 8).join(", ") + (names.length > 8 ? " <em>and " + (names.length - 8) + " more</em>" : "");
  // Populate slot picker same as individual schedule modal
  const slotSelect = form.elements.bulkScheduledSlot;
  const dateInput  = form.elements.bulkScheduledDate;
  if (isEditor) {
    document.getElementById("bulkDateWrap").classList.remove("hidden");
    document.getElementById("bulkSlotWrap").classList.add("hidden");
    dateInput.required = true; slotSelect.required = false;
    dateInput.value = "";
  } else {
    document.getElementById("bulkDateWrap").classList.add("hidden");
    document.getElementById("bulkSlotWrap").classList.remove("hidden");
    dateInput.required = false; slotSelect.required = true;
    const slots = upcomingSlots();
    if (!slots.length) {
      slotSelect.innerHTML = "<option value=''>No dates available -- contact HR</option>";
    } else {
      slotSelect.innerHTML = ["<option value=''>Select a date...</option>", ...slots.map(sl => {
        const booked  = slotBookedCount(sl.date);
        const spots   = Math.max(0, sl.capacity - booked);
        const label   = sl.label ? sl.label + " (" + fmtDate(sl.date) + ")" : fmtDate(sl.date);
        return "<option value='" + sl.date + "'" + (spots === 0 ? " disabled" : "") + ">" + label + " -- " + spots + " spots left</option>";
      })].join("");
    }
  }
  modal.classList.remove("hidden");
}

function closeBulkScheduleModal() {
  document.getElementById("bulkScheduleModal").classList.add("hidden");
  document.getElementById("bulkScheduleForm").reset();
}

document.addEventListener("DOMContentLoaded", function() {
  const bsModal = document.getElementById("bulkScheduleModal");
  const bsForm  = document.getElementById("bulkScheduleForm");
  if (!bsModal || !bsForm) return;

  bsModal.addEventListener("click", function(e) { if (e.target === bsModal) closeBulkScheduleModal(); });
  document.getElementById("bulkScheduleClose").addEventListener("click", closeBulkScheduleModal);
  document.getElementById("bulkScheduleCancel").addEventListener("click", closeBulkScheduleModal);

  bsForm.addEventListener("submit", async function(e) {
    e.preventDefault();
    const d    = formData(bsForm);
    const date = d.bulkScheduledDate || d.bulkScheduledSlot;
    const note = d.bulkScheduleNote || "";
    if (!date) { showToast("Please select a date."); return; }

    const btn = bsForm.querySelector("button[type=submit]");
    btn.disabled = true; btn.textContent = "Scheduling...";
    setSyncState("syncing");

    const empIds = [...bulkSelectedEmpIds];
    let saved = 0;
    try {
      for (const empId of empIds) {
        const emp = state.employees.find(ex => ex.id === empId);
        if (!emp) continue;
        // Schedule ALL cert types for this employee
        for (const type of CERT_TYPES) {
          const cert = emp.certificates[type] || {};
          const s    = getCertSummary(emp, type);
          if (s.status === "Valid") continue; // skip valid certs
          const updated = { ...cert, scheduledDate: date, scheduleNote: note, scheduledTime: "" };
          emp.certificates[type] = updated;
          await upsertCertificate(empId, type, updated, emp._certIds?.[type]);
          saved++;
        }
      }
      setSyncState("idle");
      bulkSelectedEmpIds.clear();
      updateBulkScheduleBar();
      closeBulkScheduleModal();
      renderAll();
      showToast("Scheduled " + empIds.length + " employee(s) across " + saved + " certificate(s).");
    } catch(err) {
      setSyncState("error");
      showToast("Bulk schedule failed: " + err.message);
    } finally {
      btn.disabled = false; btn.textContent = "Confirm Schedule";
    }
  });

  // Clear bulk schedule
  document.getElementById("bulkScheduleClear").addEventListener("click", async function() {
    const empIds = [...bulkSelectedEmpIds];
    if (!empIds.length) return;
    const btn = this;
    btn.disabled = true;
    setSyncState("syncing");
    try {
      for (const empId of empIds) {
        const emp = state.employees.find(ex => ex.id === empId);
        if (!emp) continue;
        for (const type of CERT_TYPES) {
          const cert = emp.certificates[type];
          if (!cert || !cert.scheduledDate) continue;
          const updated = { ...cert, scheduledDate: "", scheduleNote: "", scheduledTime: "" };
          emp.certificates[type] = updated;
          await upsertCertificate(empId, type, updated, emp._certIds?.[type]);
        }
      }
      setSyncState("idle");
      bulkSelectedEmpIds.clear();
      updateBulkScheduleBar();
      closeBulkScheduleModal();
      renderAll();
      showToast("Cleared schedules for " + empIds.length + " employee(s).");
    } catch(err) {
      setSyncState("error");
      showToast("Failed: " + err.message);
    } finally {
      btn.disabled = false;
    }
  });

  // Deselect all
  document.querySelectorAll(".bulk-deselect-all").forEach(function(btn) {
    btn.addEventListener("click", function() {
      bulkSelectedEmpIds.clear();
      updateBulkScheduleBar();
      CERT_TYPES.forEach(renderSectionRows);
    });
  });
});

function openScheduleModal(empId, type) {
  if (!canSchedule()) return;
  const emp = state.employees.find(x => x.id === empId); if (!emp) return;
  const cert = emp.certificates[type] || {};
  document.getElementById("scheduleModalTitle").textContent = `Schedule ${CERTIFICATES[type].label} Renewal - ${emp.name}`;
  scheduleModalForm.elements.employeeId.value   = empId;
  scheduleModalForm.elements.type.value         = type;
  scheduleModalForm.elements.scheduleNote.value = cert.scheduleNote || "";

  const dateWrap = document.getElementById("scheduleDateWrap");
  const slotWrap = document.getElementById("scheduleSlotWrap");
  const dateInput = scheduleModalForm.elements.scheduledDate;
  const slotSelect = scheduleModalForm.elements.scheduledSlot;

  if (isEditor) {
    // Editors: free date picker (full authority)
    dateWrap.classList.remove("hidden"); slotWrap.classList.add("hidden");
    dateInput.required = true; slotSelect.required = false;
    dateInput.value = cert.scheduledDate || "";
  } else {
    // Ops: can only pick from editor-approved slot dates
    dateWrap.classList.add("hidden"); slotWrap.classList.remove("hidden");
    dateInput.required = false; slotSelect.required = true;
    const slots = upcomingSlots();
    if (!slots.length) {
      slotSelect.innerHTML = `<option value="">No dates available -- contact HR</option>`;
    } else {
      slotSelect.innerHTML = [`<option value="">Select a date…</option>`, ...slots.map(sl => {
        const booked  = slotBookedCount(sl.date);
        const isCurrent = cert.scheduledDate === sl.date;
        const full    = booked >= sl.capacity && !isCurrent;
        const txt = `${fmtDate(sl.date)}${sl.label ? ` -- ${escHtml(sl.label)}` : ""} (${booked}/${sl.capacity}${full ? " FULL" : ""})`;
        return `<option value="${sl.date}" ${full ? "disabled" : ""} ${isCurrent ? "selected" : ""}>${txt}</option>`;
      })].join("");
    }
  }
  scheduleModal.classList.remove("hidden");
}

function closeScheduleModal() {
  scheduleModal.classList.add("hidden");
  scheduleModalForm.reset();
}

document.getElementById("scheduleModalClose").addEventListener("click", closeScheduleModal);
document.getElementById("scheduleModalCancel").addEventListener("click", closeScheduleModal);
scheduleModal.addEventListener("click", e => { if (e.target === scheduleModal) closeScheduleModal(); });

scheduleModalForm.addEventListener("submit", async e => {
  e.preventDefault(); if (!canSchedule()) return;
  const d    = formData(e.currentTarget);
  const emp  = state.employees.find(x => x.id === d.employeeId); if (!emp) return;
  const type = d.type;
  const prev = emp.certificates[type] || {};

  // Editors use the free date; ops use the slot dropdown
  const chosenDate = isEditor ? d.scheduledDate : d.scheduledSlot;
  if (!chosenDate) { showToast("Please select a date."); return; }

  if (!isEditor) {
    // Validate the slot server-side of the app: must exist, be upcoming, and have capacity
    const slot = upcomingSlots().find(sl => sl.date === chosenDate);
    if (!slot) { showToast("That date is not available. Please pick from the list."); return; }
    const booked = slotBookedCount(slot.date);
    const alreadyOnThisDate = prev.scheduledDate === slot.date;
    if (!alreadyOnThisDate && booked >= slot.capacity) {
      showToast(`❌ ${fmtDate(slot.date)} is full (${booked}/${slot.capacity}). Pick another date.`);
      openScheduleModal(d.employeeId, type); // refresh counts in dropdown
      return;
    }
  }

  const certData = { ...prev, scheduledDate: chosenDate, scheduleNote: d.scheduleNote || "", scheduledTime: "" };
  emp.certificates[type] = certData;
  setSyncState("syncing");
  try {
    const certId = await upsertCertificate(emp.id, type, certData, emp._certIds?.[type]);
    if (!emp._certIds) emp._certIds = {};
    emp._certIds[type] = certId;
    setSyncState("idle"); closeScheduleModal(); renderAll();
    showToast(`✅ Renewal scheduled for ${emp.name} on ${fmtDate(chosenDate)}.`);
  } catch(err) { setSyncState("error"); showToast(`Save failed: ${err.message}`); }
});

document.getElementById("scheduleModalClear").addEventListener("click", async () => {
  if (!canSchedule()) return;
  const empId = scheduleModalForm.elements.employeeId.value;
  const type  = scheduleModalForm.elements.type.value;
  const emp   = state.employees.find(x => x.id === empId); if (!emp) return;
  if (!confirm("Clear the scheduled renewal date?")) return;
  const prev = emp.certificates[type] || {};
  const certData = { ...prev, scheduledDate: "", scheduleNote: "", scheduledTime: "" };
  emp.certificates[type] = certData;
  setSyncState("syncing");
  try {
    await upsertCertificate(emp.id, type, certData, emp._certIds?.[type]);
    setSyncState("idle"); closeScheduleModal(); renderAll();
    showToast("Schedule cleared.");
  } catch(err) { setSyncState("error"); showToast(`Failed: ${err.message}`); }
});

async function deleteSlot(id) {
  if (!isEditor) return;
  const slot = state.slots.find(sl => sl.id === id); if (!slot) return;
  const booked = slotBookedCount(slot.date);
  const msg = booked
    ? `Remove ${fmtDate(slot.date)}? ${booked} employee(s) are scheduled on this date -- their schedules will be KEPT, but ops cannot add more to it.`
    : `Remove ${fmtDate(slot.date)} from the schedule dates?`;
  if (!confirm(msg)) return;
  setSyncState("syncing");
  try {
    const { error } = await sb.from("schedule_slots").delete().eq("id", id);
    if (error) throw error;
    state.slots = state.slots.filter(sl => sl.id !== id);
    setSyncState("idle"); renderSlots();
    showToast("Schedule date removed.");
  } catch(err) { setSyncState("error"); showToast(`Failed: ${err.message}`); }
}

function renderSlots() {
  const el = document.getElementById("slotList"); if (!el) return;
  const today = new Date(); today.setHours(0,0,0,0);
  const slots = [...state.slots].sort((a,b) => a.date.localeCompare(b.date));
  if (!slots.length) { el.innerHTML = '<div class="empty-state">No schedule dates yet. Add dates above for the operations team.</div>'; return; }
  el.innerHTML = slots.map(sl => {
    const booked = slotBookedCount(sl.date);
    const past   = new Date(`${sl.date}T00:00:00`) < today;
    const full   = booked >= sl.capacity;
    const badgeTxt = past ? "past" : (full ? "FULL" : `${booked}/${sl.capacity}`);
    return `<div class="slot-item ${past ? "slot-past" : ""}">
      <div><strong>${fmtDate(sl.date)}</strong>${sl.label ? ` <span class="muted">-- ${escHtml(sl.label)}</span>` : ""}</div>
      <span class="slot-count ${full && !past ? "slot-full" : ""}">${badgeTxt}</span>
      <button class="text-btn danger" data-action="del-slot" data-id="${sl.id}" type="button">Remove</button>
    </div>`;
  }).join("");
}

// ── Per-section (BFS / OHC) wiring ────────────────────────────────────────────
function initSection(type) {
  // Use the section suffix from whichever market config has this type
  const allSuffixes = Object.assign({}, MARKET_CONFIG.UAE.sectionSuffix, MARKET_CONFIG.Qatar.sectionSuffix);
  const sfx = allSuffixes[type];
  if (!sfx) return; // unknown type, skip
  const employeeForm    = document.getElementById(`employeeForm${sfx}`);
  if (!employeeForm) return; // DOM element not found, skip
  const showBulkCertBtn = document.getElementById(`showBulkCert${sfx}`);
  const showBulkEmpBtn  = document.getElementById(`showBulkUpload${sfx}`);
  const bulkCertSection = document.getElementById(`bulkCertSection${sfx}`);
  const bulkEmpSection  = document.getElementById(`bulkEmpSection${sfx}`);
  const bulkUploadForm  = document.getElementById(`bulkUploadForm${sfx}`);
  const downloadTplBtn  = document.getElementById(`downloadEmployeeTemplate${sfx}`);
  const cancelEditBtn   = document.getElementById(`cancelEmployeeEdit${sfx}`);
  const bulkCertInput   = document.getElementById(`bulkCertInput${sfx}`);
  const bulkCertFolder  = document.getElementById(`bulkCertFolder${sfx}`);
  const bulkCertPreview = document.getElementById(`bulkCertPreview${sfx}`);
  const bulkCertActions = document.getElementById(`bulkCertActions${sfx}`);
  const bulkCertConfirm = document.getElementById(`bulkCertConfirm${sfx}`);
  const bulkCertClear   = document.getElementById(`bulkCertClear${sfx}`);
  const search          = document.getElementById(`employeeSearch${sfx}`);
  const deptFilter      = document.getElementById(`employeeDepartmentFilter${sfx}`);
  const statFilter      = document.getElementById(`employeeStatusFilter${sfx}`);
  const certificateForm = document.getElementById(`certificateForm${sfx}`);

  // Add / edit employee
  employeeForm.addEventListener("submit", async e => {
    e.preventDefault(); if (!isEditor) return;
    const d        = formData(e.currentTarget);
    let existing   = state.employees.find(x => x.id === d.editingId);
    const dupId    = state.employees.find(x => x.employeeId.toLowerCase() === d.employeeId.trim().toLowerCase() && x.id !== d.editingId);
    if (dupId) {
      if (UNIVERSAL_TYPES.includes(type) && certApplies(dupId, type)) { showToast("Employee ID already in use."); return; }
      // Existing ID not yet on this list: enroll that employee instead of rejecting
      existing = dupId;
    }
    const id        = existing?.id || crypto.randomUUID();
    const issueDate = parseDate(d[`${type}IssueDate`]);
    if (!issueDate && !certApplies(existing || {certificates:{}}, type)) {
      showToast(`${CERTIFICATES[type].label} Issue Date is required to add someone to this list.`); return;
    }
    const certData  = existing ? JSON.parse(JSON.stringify(existing.certificates)) : createEmptyCertificates();
    if (issueDate) certData[type] = { ...(certData[type]||{}), issueDate, expiryDate: calcExpiry(issueDate, CERTIFICATES[type].validYears) };
    const emp = { id, name: d.name.trim(), employeeId: d.employeeId.trim(), department: d.department.trim(),
                  certificates: certData, _certIds: existing?._certIds || {},
                  createdAt: existing?.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString() };
    state.employees = existing ? state.employees.map(x => x.id === existing.id ? emp : x) : [emp, ...state.employees];
    resetEmployeeForm(type); renderAll(); setSyncState("syncing");
    try {
      const dbId = await upsertEmployee(emp);
      // FIX BUG3: update _certIds in state after successful DB write
      if (issueDate) {
        const certId = await upsertCertificate(dbId, type, certData[type], emp._certIds?.[type]);
        const inState = state.employees.find(x => x.id === id);
        if (inState) { if (!inState._certIds) inState._certIds = {}; inState._certIds[type] = certId; }
      }
      const group = getCertGroup(type);
      for (const sibling of group) {
        if (sibling === type) continue;
        if (!certData[sibling] || (!certData[sibling].issueDate && !certData[sibling].expiryDate)) {
          const emptyCert = { issueDate: "", expiryDate: "", scheduledDate: "", scheduleNote: "" };
          certData[sibling] = emptyCert;
          const inState2 = state.employees.find(x => x.id === id);
          if (inState2) inState2.certificates[sibling] = emptyCert;
          const sibId = await upsertCertificate(dbId, sibling, emptyCert, emp._certIds?.[sibling]);
          if (inState2) { if (!inState2._certIds) inState2._certIds = {}; inState2._certIds[sibling] = sibId; }
        }
      }
      setSyncState("idle");
    } catch(err) { console.error(err); setSyncState("error"); showToast(`Save failed: ${err.message}`); }
    showToast(dupId ? `Added ${emp.name} to ${CERTIFICATES[type].label} list.` : existing ? "Employee updated." : "Employee added.");
  });

  cancelEditBtn.addEventListener("click", () => { resetEmployeeForm(type); setEmployeeFormOpen(type, false); });

  // One green action per section: "+ Add employee" opens the quick form
  const headingActions = employeeForm.closest(".panel")?.querySelector(".panel-heading-actions");
  if (headingActions && !document.getElementById(`showAddEmployee${sfx}`)) {
    const addBtn = document.createElement("button");
    addBtn.id = `showAddEmployee${sfx}`;
    addBtn.type = "button";
    addBtn.className = "primary-btn";
    addBtn.textContent = "+ Add employee";
    headingActions.insertBefore(addBtn, headingActions.firstChild);
    addBtn.addEventListener("click", () => setEmployeeFormOpen(type, employeeForm.classList.contains("hidden")));
  }
  employeeForm.classList.add("hidden");

  // Bulk cert toggle
  showBulkCertBtn.addEventListener("click", () => {
    const h = bulkCertSection.classList.toggle("hidden");
    if (!h) setEmployeeFormOpen(type, false);
    bulkEmpSection.classList.add("hidden"); showBulkEmpBtn.textContent = "Import CSV";
    showBulkCertBtn.textContent = h ? "Attach files" : "Close";
  });
  // Bulk emp toggle
  showBulkEmpBtn.addEventListener("click", () => {
    const h = bulkEmpSection.classList.toggle("hidden");
    if (!h) setEmployeeFormOpen(type, false);
    bulkCertSection.classList.add("hidden"); showBulkCertBtn.textContent = "Attach files";
    showBulkEmpBtn.textContent = h ? "Import CSV" : "✕ Close";
  });

  downloadTplBtn.addEventListener("click", () => downloadTemplate(type));

  // CSV bulk employee upload
  bulkUploadForm.addEventListener("submit", async e => {
    e.preventDefault(); if (!isEditor) return;
    const form = e.currentTarget;
    const file = form.elements.csvFile.files[0]; if (!file) return;
    const btn  = form.querySelector("button[type=submit]");
    btn.disabled = true; btn.textContent = "Importing…";
    showProgressToast("Reading file…", 0);
    try {
      const result = await importFromCsv(await file.text());
      form.reset(); renderAll();
      hideProgressToast();
      showToast(`✅ Done: ${result.added} added, ${result.updated} updated, ${result.skipped} skipped.`);
    } catch(err) {
      hideProgressToast();
      showToast(`❌ Import failed: ${err.message}`);
    } finally {
      btn.disabled = false; btn.textContent = "Upload & Import";
    }
  });

  // Bulk cert file upload
  let bulkRows = [];
  const CERT_FILE_RE = /\.(pdf|png|jpe?g|gif|webp|bmp|heic|heif)$/i;
  function handleBulkSelection(fileList) {
    const files = Array.from(fileList || []).filter(f => CERT_FILE_RE.test(f.name));
    if (!files.length) { bulkCertPreview.classList.add("hidden"); bulkCertActions.classList.add("hidden"); bulkRows = []; return; }
    bulkRows = buildPreview(files, type);
    renderPreview(bulkRows, bulkCertPreview, type);
    bulkCertActions.classList.remove("hidden");
  }
  bulkCertInput.addEventListener("change", () => handleBulkSelection(bulkCertInput.files));
  if (bulkCertFolder) bulkCertFolder.addEventListener("change", () => handleBulkSelection(bulkCertFolder.files));
  bulkCertConfirm.addEventListener("click", async () => {
    if (!isEditor) return;
    if (!bulkRows.length) { showToast("No files selected."); return; }
    const matchedCount = bulkRows.filter(r => r.match).length;
    if (!matchedCount) { showToast("No files matched any employee ID. Check filenames match Employee IDs e.g. CK-1024.pdf"); return; }

    // Disable button during upload
    const confirmBtn = document.getElementById(`bulkCertConfirm${sfx}`);
    confirmBtn.disabled = true; confirmBtn.textContent = "Uploading…";
    setSyncState("syncing");
    try {
      const count = await applyBulkFiles(bulkRows, type);
      hideProgressToast();
      setSyncState("idle"); renderAll();
      showToast(count > 0 ? `✅ ${count} ${CERTIFICATES[type].label} file(s) attached successfully.` : `⚠️ No files were attached -- check console for errors.`);
    } catch(err) {
      hideProgressToast();
      setSyncState("error");
      showToast(`❌ Bulk attach failed: ${err.message}`);
    } finally {
      confirmBtn.disabled = false; confirmBtn.textContent = "Attach Files";
    }
    bulkCertInput.value = ""; if (bulkCertFolder) bulkCertFolder.value = ""; bulkCertPreview.classList.add("hidden"); bulkCertActions.classList.add("hidden"); bulkRows = [];
  });
  bulkCertClear.addEventListener("click", () => {
    bulkCertInput.value = ""; if (bulkCertFolder) bulkCertFolder.value = ""; bulkCertPreview.classList.add("hidden"); bulkCertActions.classList.add("hidden"); bulkRows = [];
  });

  search.addEventListener("input",      () => renderSectionRows(type));
  deptFilter.addEventListener("change", () => renderSectionRows(type));
  statFilter.addEventListener("change", () => renderSectionRows(type));

  // Cert edit panel
  certificateForm.addEventListener("submit", async e => {
    e.preventDefault(); if (!isEditor) return;
    const d    = formData(e.currentTarget);
    const emp  = state.employees.find(x => x.id === d.employeeId); if (!emp) return;
    const file = e.currentTarget.elements.file.files[0];
    const prev = emp.certificates[type] || {};
    setSyncState("syncing");
    try {
      if (file && prev.file?.filePath) await deleteStorageFile(prev.file.filePath);
      const uploaded = file ? await readCertFile(file, emp.employeeId, type) : prev.file || null;
      const certData = { issueDate: d.issueDate, expiryDate: d.expiryDate || calcExpiry(d.issueDate, CERTIFICATES[type].validYears), file: uploaded };
      emp.certificates[type] = certData;
      // FIX BUG1: update _certIds after upsert
      const certId = await upsertCertificate(emp.id, type, certData, emp._certIds?.[type]);
      if (!emp._certIds) emp._certIds = {};
      emp._certIds[type] = certId;
      setSyncState("idle"); hideCertEdit(type); renderAll();
      showToast(`${CERTIFICATES[type].label} saved for ${emp.name}.`);
    } catch(err) { console.error(err); setSyncState("error"); showToast(`Save failed: ${err.message}`); }
  });
  certificateForm.elements.issueDate.addEventListener("change", e => {
    if (e.target.value) certificateForm.elements.expiryDate.value = calcExpiry(e.target.value, CERTIFICATES[type].validYears);
  });
  document.getElementById(`cancelCertEdit${sfx}`).addEventListener("click", () => hideCertEdit(type));
}

// ── Employee helpers ──────────────────────────────────────────────────────────
function resetEmployeeForm(type) {
  const sfx = SECTION_SUFFIX[type];
  document.getElementById(`employeeForm${sfx}`).reset();
  document.getElementById(`employeeForm${sfx}`).elements.editingId.value = "";
  document.getElementById(`employeeFormTitle${sfx}`).textContent    = "Employees";
  document.getElementById(`employeeSubmitButton${sfx}`).textContent = "Add Employee";
  document.getElementById(`cancelEmployeeEdit${sfx}`).classList.add("hidden");
}
function showCertEdit(empId, type) {
  const emp = state.employees.find(x => x.id === empId); if (!emp) return;
  const sfx  = SECTION_SUFFIX[type];
  const form = document.getElementById(`certificateForm${sfx}`);
  document.getElementById(`certEditTitle${sfx}`).textContent = `Edit ${CERTIFICATES[type].label} - ${emp.name}`;
  form.elements.employeeId.value = empId;
  form.elements.issueDate.value  = emp.certificates[type]?.issueDate  || "";
  form.elements.expiryDate.value = emp.certificates[type]?.expiryDate || "";
  document.getElementById(`certEditPanel${sfx}`).classList.remove("hidden");
  document.getElementById(`certEditPanel${sfx}`).scrollIntoView({ behavior: "smooth", block: "start" });
}
function hideCertEdit(type) {
  document.getElementById(`certEditPanel${SECTION_SUFFIX[type]}`).classList.add("hidden");
  document.getElementById(`certificateForm${SECTION_SUFFIX[type]}`).reset();
}
function editEmployee(id, type) {
  if (!isEditor) return;
  const e = state.employees.find(x => x.id === id); if (!e) return;
  const sfx  = SECTION_SUFFIX[type];
  const form = document.getElementById(`employeeForm${sfx}`);
  form.elements.editingId.value  = e.id;
  form.elements.name.value       = e.name;
  form.elements.employeeId.value = e.employeeId;
  form.elements.department.value = e.department;
  form.elements[`${type}IssueDate`].value = e.certificates?.[type]?.issueDate || "";
  document.getElementById(`employeeFormTitle${sfx}`).textContent    = `Editing: ${e.name}`;
  document.getElementById(`employeeSubmitButton${sfx}`).textContent = "Save Changes";
  document.getElementById(`cancelEmployeeEdit${sfx}`).classList.remove("hidden");
  showView(type); setEmployeeFormOpen(type, true); form.elements.name.focus();
  form.scrollIntoView({ behavior: "smooth", block: "start" });
}
// "Remove" takes the person off THIS section only (and its linked list: BFS + OHC go together).
// Their other certificates stay. The employee record is deleted only when no list is left.
async function deleteEmployee(id, section) {
  if (!isEditor) return;
  const e = state.employees.find(x => x.id === id);
  if (!e) return;
  const types = section ? getCertGroup(section) : CERT_TYPES;
  const label = types.map(t => CERTIFICATES[t] ? CERTIFICATES[t].label : t.toUpperCase()).join(" + ");
  if (!confirm(`Remove ${e.name} from ${label}?\n\nTheir other certificates stay as they are.`)) return;

  const remaining = Object.keys(e.certificates || {}).filter(t =>
    !types.includes(t) && ((e._certPresence && e._certPresence.has(t)) || hasCertData(e, t)));

  setSyncState("syncing");
  try {
    for (const t of types) {
      if (e.certificates[t]?.file?.filePath) await deleteStorageFile(e.certificates[t].file.filePath);
      await deleteCertFromDb(id, t);
      e.certificates[t] = {};
      if (e._certIds) e._certIds[t] = null;
      if (e._certPresence) e._certPresence.delete(t);
    }
    if (!remaining.length) {
      await deleteEmployeeFromDb(id); // on no list any more: remove the person completely
      state.employees = state.employees.filter(x => x.id !== id);
    }
    setSyncState("idle");
    renderAll();
    showToast(remaining.length ? `${e.name} removed from ${label}.` : `${e.name} removed.`);
  } catch (err) {
    setSyncState("error"); showToast(`Remove failed: ${err.message}`);
  }
}
async function clearCertificate(empId, type) {
  if (!isEditor) return;
  const e = state.employees.find(x => x.id === empId);
  if (!e) return;
  const hasFile = e.certificates[type]?.file;
  const hasDates = e.certificates[type]?.issueDate;
  if (!hasFile && !hasDates) return;

  // Ask specifically what to delete
  const hasFileMsg = hasFile ? `certificate file "${e.certificates[type].file.name}"` : "";
  const confirmMsg = hasFile
    ? `Remove the uploaded ${CERTIFICATES[type].label} file for ${e.name}?

The issue date and expiry date will be kept.`
    : `Clear all ${CERTIFICATES[type].label} certificate dates for ${e.name}?`;
  if (!confirm(confirmMsg)) return;

  setSyncState("syncing");
  try {
    if (hasFile) {
      // Only remove the file -- keep issue date and expiry date
      const oldPath = e.certificates[type].file.filePath;
      if (oldPath) await deleteStorageFile(oldPath);
      e.certificates[type] = {
        ...e.certificates[type],
        file: null,
      };
      // Update DB row: null out file columns only, keep dates
      const { error } = await sb.from("certificates")
        .update({ file_name: null, file_path: null, updated_at: new Date().toISOString() })
        .eq("employee_id", empId)
        .eq("type", type);
      if (error) throw error;
      showToast(`${CERTIFICATES[type].label} file removed. Dates kept.`);
    } else {
      // No file -- wipe the whole cert record (dates only)
      e.certificates[type] = {};
      await deleteCertFromDb(empId, type);
      if (e._certIds) e._certIds[type] = null;
      showToast(`${CERTIFICATES[type].label} certificate cleared.`);
    }
    renderAll(); setSyncState("idle");
  } catch(err) {
    setSyncState("error");
    showToast(`Delete failed: ${err.message}`);
  }
}

// ── Delegated click handler ────────────────────────────────────────────────────
document.body.addEventListener("click", e => {
  const btn = e.target.closest("[data-action]"); if (!btn) return;
  const a = btn.dataset.action;
  if (a === "edit-emp")    editEmployee(btn.dataset.id, btn.dataset.section);
  if (a === "del-emp")     deleteEmployee(btn.dataset.id, btn.dataset.section);
  if (a === "edit-cert")   showCertEdit(btn.dataset.eid, btn.dataset.type);
  if (a === "del-cert")    clearCertificate(btn.dataset.eid, btn.dataset.type);
  if (a === "upload-cert")  openCertModal(btn.dataset.eid, btn.dataset.type);
  if (a === "schedule-cert") openScheduleModal(btn.dataset.eid, btn.dataset.type);
  if (a === "del-slot")    deleteSlot(btn.dataset.id);
});

// ── Bulk cert file matching ────────────────────────────────────────────────────
function buildPreview(files, type) {
  return Array.from(files).map(f => {
    const match = matchFile(f.name);
    // Skip if this employee already has a certificate FILE attached for this type
    const already = !!(match && match.employee.certificates?.[type]?.file);
    return { file: f, match, already };
  });
}
function matchFile(fileName) {
  const base = fileName.replace(/\.[^.]+$/, "").trim();
  const norm  = s => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const lower = base.toLowerCase();
  const nb    = norm(base);

  // 1. Exact employee ID match  (CK-1024.pdf)
  let emp = state.employees.find(e => e.employeeId.trim().toLowerCase() === lower);
  if (emp) return { employee: emp, how: "ID" };

  // 2. Exact full name match  (Ahmed Mohammed.pdf)
  emp = state.employees.find(e => e.name.trim().toLowerCase() === lower);
  if (emp) return { employee: emp, how: "name" };

  // 3. Normalised full name (ignores spaces/punctuation)  (AhmedMohammed.pdf)
  emp = state.employees.find(e => norm(e.name) === nb);
  if (emp) return { employee: emp, how: "name" };

  // 4. First name only -- file base matches first word of employee name  (Ahmed.pdf)
  emp = state.employees.find(e => e.name.trim().toLowerCase().split(/\s+/)[0] === lower);
  if (emp) return { employee: emp, how: "first name" };

  // 5. Employee name STARTS WITH file base  (Ajay.pdf -> Ajay Kumar)
  emp = state.employees.find(e => norm(e.name).startsWith(nb) && nb.length >= 4);
  if (emp) return { employee: emp, how: "partial" };

  // 6. File base is contained within employee name  (AjayKumar.pdf -> Ajay Kumar)
  emp = state.employees.find(e => norm(e.name).includes(nb) && nb.length >= 4);
  if (emp) return { employee: emp, how: "partial" };

  return null;
}
function renderPreview(rows, el, type) {
  const toUpload = rows.filter(r => r.match && !r.already).length;
  const skipped  = rows.filter(r => r.match && r.already).length;
  const unmatched = rows.length - toUpload - skipped;
  let html = `<p class="bulk-summary"><strong>${CERTIFICATES[type].label}</strong> · ${toUpload} new file(s) will be uploaded`
    + (skipped ? ` · <span class="status-expiring">${skipped} skipped (already uploaded)</span>` : ``)
    + (unmatched ? ` · <span class="status-expired">${unmatched} no match</span>` : ``) + `</p>`;
  html += `<div class="table-wrap"><table><thead><tr><th>File</th><th>Matched Employee</th><th>Status</th></tr></thead><tbody>`;
  rows.forEach(r => {
    const matchCell = r.match
      ? `<span class="${r.already ? "muted" : "status-valid"}">${escHtml(r.match.employee.name)}</span>`
      : `<span class="status-expired">No match</span>`;
    let statusCell;
    if (!r.match)        statusCell = `<span class="muted">--</span>`;
    else if (r.already)  statusCell = `<span class="status-expiring">Already uploaded -- will skip</span>`;
    else                 statusCell = `<span class="status-valid">Will upload (${escHtml(r.match.how)})</span>`;
    html += `<tr><td>${escHtml(r.file.name)}</td><td>${matchCell}</td><td>${statusCell}</td></tr>`;
  });
  html += `</tbody></table></div>`;
  el.innerHTML = html; el.classList.remove("hidden");
}
async function applyBulkFiles(rows, type) {
  const skipped = rows.filter(r => r.match && r.already).length;
  const matched = rows.filter(r => r.match && !r.already);
  if (!matched.length) {
    showToast(skipped ? `All ${skipped} matched file(s) already uploaded -- nothing to do.` : "No files matched any employee ID.");
    return 0;
  }
  if (skipped) showToast(`Skipping ${skipped} file(s) already uploaded…`);

  let count = 0, failed = 0;
  for (let i = 0; i < matched.length; i++) {
    const r   = matched[i];
    const emp = state.employees.find(e => e.id === r.match.employee.id);
    if (!emp) continue;

    const pct = Math.round(((i) / matched.length) * 90);
    showProgressToast(`Uploading ${i + 1} of ${matched.length}: ${r.file.name}`, pct);

    try {
      // Delete old storage file if replacing
      if (emp.certificates[type]?.file?.filePath) await deleteStorageFile(emp.certificates[type].file.filePath);

      // Use employeeId (text code) as the storage folder -- not the DB UUID
      const fileObj  = await readCertFile(r.file, emp.employeeId, type);
      const certData = { ...(emp.certificates[type] || {}), file: fileObj };
      emp.certificates[type] = certData;

      // Upsert the cert record -- upsertCertificate resolves the real DB id internally
      const certId = await upsertCertificate(emp.id, type, certData, emp._certIds?.[type]);
      if (!emp._certIds) emp._certIds = {};
      emp._certIds[type] = certId;
      count++;
    } catch(err) {
      failed++;
      console.error(`Failed to attach ${r.file.name}:`, err.message);
      showToast(`❌ Failed: ${r.file.name} -- ${err.message}`);
      await new Promise(r => setTimeout(r, 1500)); // show error briefly
    }
  }

  showProgressToast("Saving to database…", 95);
  return count;
}

document.getElementById("exportPdfTop").addEventListener("click", exportPDF);

// ── Gmail draft ────────────────────────────────────────────────────────────────
function openGmailDraft(items) {
  if (!items.length) { showToast("No alerts due."); return; }
  const to      = state.settings.managerEmail || "";
  const subject = encodeURIComponent(`${MARKET} Kitchen Certificate Alert - ${items.length} item(s) need attention`);
  const lines   = ["Hello,","",`The following ${items.length} certificate renewal(s) require attention:`,"",
    ...items.map(i=>`• ${i.employeeName} (${i.employeeId}) · ${i.certType}: ${i.status}`+(i.expiryDate?` · Expires: ${fmtDate(i.expiryDate)}`:"")+(i.daysLeft!==null?` · ${fmtDays(i.daysLeft)}`:"")),
    "","Please arrange renewals and update the portal once new certificates are issued.","","Calo Compliance Portal - " + MARKET + " Kitchen"];
  window.open(`https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(to)}&su=${subject}&body=${encodeURIComponent(lines.join("\n"))}`, "_blank");
  showToast("Opening Gmail draft…");
}

// ── Render ─────────────────────────────────────────────────────────────────────
function render() {
  const ok = Boolean(session?.email);
  loginView.classList.toggle("hidden", ok);
  appShell.classList.toggle("hidden", !ok);
  document.getElementById("signedInEmail").textContent = session?.email || "--";
  if (!ok) return;
  document.querySelectorAll(".editor-only").forEach(el => el.classList.toggle("hidden", !isEditor));
  document.querySelectorAll(".editor-only-col").forEach(el => el.classList.toggle("hidden", !isEditor));
  const badgeEl = document.getElementById("viewerBadge");
  badgeEl.classList.toggle("hidden", isEditor);
  badgeEl.textContent = "👁 View only";
  renderAll();
}
// ── New employee: enter the person once, tick the certificates they need ─────
function neDepartments() { return departmentList(); }
function neGroups() { return (MARKET_CONFIG[MARKET] && MARKET_CONFIG[MARKET].certGroups) || CERT_TYPES.map(t => [t]); }

function ensureNewEmployeeButton() {
  let btn = document.getElementById("newEmployeeTop");
  if (!btn) {
    const anchor = document.getElementById("exportPdfTop");
    if (!anchor) return;
    btn = document.createElement("button");
    btn.id = "newEmployeeTop"; btn.type = "button"; btn.className = "secondary-btn"; btn.textContent = "+ New employee";
    anchor.parentElement.insertBefore(btn, anchor);
    btn.addEventListener("click", openNewEmployee);
  }
  btn.classList.toggle("hidden", !isEditor);
}

function openNewEmployee() {
  if (!isEditor) return;
  let modal = document.getElementById("newEmpModal");
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "newEmpModal"; modal.className = "modal-overlay hidden";
    modal.innerHTML = `
      <div class="modal-box new-emp-box" role="dialog" aria-modal="true" aria-labelledby="neTitle">
        <div class="modal-header"><h3 id="neTitle">New employee</h3><button class="modal-close" type="button" data-ne-close aria-label="Close">×</button></div>
        <form id="newEmpForm" class="modal-form" autocomplete="off">
          <div class="ne-grid">
            <label>Employee ID<input name="employeeId" required placeholder="FTE0123" /></label>
            <label>Name<input name="name" required placeholder="Full name" /></label>
            <label>Department<select name="department" required></select></label>
          </div>
          <p id="neExisting" class="ne-existing hidden"></p>
          <div class="ne-head">Certificates needed <span class="muted">Dates are optional; leave blank if they still need the training.</span></div>
          <div id="neCerts" class="ne-certs"></div>
          <label id="neEidWrap" class="ne-eid hidden"><input type="checkbox" name="eid" /> Emirates ID already received, so start OHC now</label>
          <p id="neError" class="ne-error"></p>
          <div class="modal-actions"><button type="submit" class="primary-btn" id="neSubmit">Add employee</button><button type="button" class="ghost-btn" data-ne-close>Cancel</button></div>
        </form>
      </div>`;
    document.body.appendChild(modal);
    modal.addEventListener("click", ev => { if (ev.target === modal || ev.target.closest("[data-ne-close]")) modal.classList.add("hidden"); });
    const form = modal.querySelector("#newEmpForm");
    form.addEventListener("change", ev => {
      const pick = ev.target.closest(".ne-pick input");
      if (pick) pick.closest(".ne-cert").querySelector(".ne-dates").classList.toggle("hidden", !pick.checked);
      neSyncEid(form);
    });
    form.elements.employeeId.addEventListener("input", () => neCheckExisting(form));
    form.addEventListener("submit", ev => { ev.preventDefault(); saveNewEmployee(form); });
  }
  const form = modal.querySelector("#newEmpForm");
  form.reset();
  fillDepartmentSelect(form.elements.department);
  modal.querySelector("#neCerts").innerHTML = neGroups().map(group => {
    const badges = group.map(t => `<span class="cert-type-badge ${t}-badge">${escHtml(CERTIFICATES[t].label)}</span>`).join(" + ");
    const names = group.map(t => CERTIFICATES[t].fullName).join(" + ");
    const dates = group.map(t => `<label>${escHtml(CERTIFICATES[t].label)} issue date${isGated(t) ? " <small>(after Emirates ID)</small>" : ""}
        <input type="date" name="date_${t}" /><small class="muted">Valid ${CERTIFICATES[t].validYears} year${CERTIFICATES[t].validYears === 1 ? "" : "s"}</small></label>`).join("");
    return `<div class="ne-cert" data-group="${group.join(",")}">
      <label class="ne-pick"><input type="checkbox" value="${group.join(",")}" /> ${badges} <span class="ne-name">${escHtml(names)}</span><span class="ne-on hidden">Already on this list</span></label>
      <div class="ne-dates hidden">${dates}</div></div>`;
  }).join("");
  modal.querySelector("#neExisting").classList.add("hidden");
  modal.querySelector("#neError").textContent = "";
  modal.querySelector("#neSubmit").textContent = "Add employee";
  neSyncEid(form);
  modal.classList.remove("hidden");
  form.elements.employeeId.focus();
}

// Typing an ID that already exists switches to "add more certificates for this person"
function neCheckExisting(form) {
  const code = form.elements.employeeId.value.trim().toLowerCase();
  const emp = code && state.employees.find(e => e.employeeId.toLowerCase() === code);
  const note = document.getElementById("neExisting");
  form.querySelectorAll(".ne-cert").forEach(box => {
    const group = box.dataset.group.split(",");
    const on = Boolean(emp) && group.some(t => empBelongsInSection(emp, t));
    const cb = box.querySelector(".ne-pick input");
    cb.disabled = on; if (on) cb.checked = false;
    box.classList.toggle("is-on", on);
    box.querySelector(".ne-on").classList.toggle("hidden", !on);
    if (on) box.querySelector(".ne-dates").classList.add("hidden");
  });
  if (emp) {
    if (!form.elements.name.value.trim()) form.elements.name.value = emp.name;
    if (!form.elements.department.value) form.elements.department.value = emp.department;
    note.innerHTML = `<strong>${escHtml(emp.name)}</strong> is already in the portal. Tick any extra certificates to add.`;
    note.classList.remove("hidden");
    document.getElementById("neSubmit").textContent = "Add certificates";
  } else {
    note.classList.add("hidden");
    document.getElementById("neSubmit").textContent = "Add employee";
  }
  neSyncEid(form);
}

// The Emirates ID tick only shows when a gated cert (OHC) is picked and you are allowed to confirm
function neSyncEid(form) {
  const wrap = document.getElementById("neEidWrap"); if (!wrap) return;
  const code = form.elements.employeeId.value.trim().toLowerCase();
  const emp = code && state.employees.find(e => e.employeeId.toLowerCase() === code);
  const gatedPicked = [...form.querySelectorAll(".ne-pick input:checked")].some(cb => cb.value.split(",").some(isGated));
  wrap.classList.toggle("hidden", !(gatedPicked && canConfirmEid() && !(emp && emp.eidConfirmed)));
}

async function saveNewEmployee(form) {
  const err = document.getElementById("neError"); err.textContent = "";
  const name = form.elements.name.value.trim(), code = form.elements.employeeId.value.trim(), dept = form.elements.department.value;
  const groups = [...form.querySelectorAll(".ne-pick input:checked:not(:disabled)")].map(cb => cb.value.split(","));
  if (!code || !name || !dept) { err.textContent = "Fill in Employee ID, name and department."; return; }
  if (!groups.length) { err.textContent = "Tick at least one certificate."; return; }

  const existing = state.employees.find(e => e.employeeId.toLowerCase() === code.toLowerCase());
  const id = existing ? existing.id : crypto.randomUUID();
  const certData = existing ? JSON.parse(JSON.stringify(existing.certificates)) : createEmptyCertificates();
  const types = [].concat(...groups);
  for (const t of types) {
    const issue = parseDate(form.elements[`date_${t}`] && form.elements[`date_${t}`].value);
    certData[t] = issue ? { ...(certData[t] || {}), issueDate: issue, expiryDate: calcExpiry(issue, CERTIFICATES[t].validYears) } : (certData[t] || {});
  }
  const emp = existing || { id, createdAt: new Date().toISOString(), _certIds: {}, _certPresence: new Set(), eidConfirmed: false };
  Object.assign(emp, { name, employeeId: code, department: dept, certificates: certData, updatedAt: new Date().toISOString() });
  if (!emp._certPresence) emp._certPresence = new Set();
  if (!existing) state.employees = [emp, ...state.employees];

  const btn = document.getElementById("neSubmit"); btn.disabled = true; setSyncState("syncing");
  try {
    const dbId = await upsertEmployee(emp);
    for (const t of types) {
      const certId = await upsertCertificate(dbId, t, certData[t] || {}, emp._certIds && emp._certIds[t]);
      const live = state.employees.find(x => x.employeeId === code) || emp;
      if (!live._certIds) live._certIds = {}; live._certIds[t] = certId;
      if (!live._certPresence) live._certPresence = new Set(); live._certPresence.add(t);
    }
    let slackNote = "";
    if (form.elements.eid.checked && canConfirmEid() && types.some(isGated)) slackNote = await confirmEid((state.employees.find(x => x.employeeId === code) || emp).id, false) || "";
    setSyncState("idle");
    document.getElementById("newEmpModal").classList.add("hidden");
    renderAll();
    const live = state.employees.find(x => x.employeeId === code) || emp;
    const waiting = types.some(isGated) && !live.eidConfirmed;
    const labels = types.map(t => CERTIFICATES[t].label).join(", ");
    showToast(`${name} added to ${labels}.${waiting ? " OHC waits for Emirates ID." : ""}${slackNote}`);
  } catch (e) {
    setSyncState("error"); err.textContent = `Could not save: ${e.message}`;
  } finally { btn.disabled = false; }
}

// ── Slack requests tracker: who was messaged, delivered or not, who answered ──
let slackReqFilter = "open", slackReqCache = null;
function ensureSlackRequestsView() {
  if (document.getElementById("requests")) return;
  const dash = document.querySelector('.nav-tab[data-view="dashboard"]');
  if (dash) {
    const tab = document.createElement("button");
    tab.className = "nav-tab"; tab.type = "button"; tab.dataset.view = "requests";
    tab.innerHTML = `📨 Slack requests <span id="slackReqBadge" class="chip-count hidden"></span>`;
    dash.insertAdjacentElement("afterend", tab);
    tab.addEventListener("click", () => showView("requests"));
  }
  const host = document.getElementById("dashboard")?.parentElement; if (!host) return;
  const sec = document.createElement("section");
  sec.id = "requests"; sec.className = "view";
  sec.innerHTML = `
    <div class="section-heading"><div><h2>Slack requests</h2>
      <p>Every date request the bot sent: who got it, whether Slack delivered it, and who answered. Slack doesn't share read receipts, so "Waiting" means delivered but not answered yet.</p></div>
      <button id="slackReqRefresh" class="secondary-btn" type="button">Refresh</button></div>
    <section class="panel">
      <div id="slackReqChips" class="chip-row status-chips"></div>
      <div class="table-wrap"><table>
        <thead><tr><th>Employee</th><th>Request</th><th>Sent to</th><th>Stage</th><th>Status</th></tr></thead>
        <tbody id="slackReqRows"><tr><td colspan="5" class="empty-state">Loading...</td></tr></tbody>
      </table></div>
    </section>`;
  host.appendChild(sec);
  sec.querySelector("#slackReqRefresh").addEventListener("click", () => loadSlackRequests(true));
  sec.querySelector("#slackReqChips").addEventListener("click", ev => {
    const c = ev.target.closest("[data-f]"); if (!c) return; slackReqFilter = c.dataset.f; renderSlackRequests();
  });
}

async function loadSlackRequests(force) {
  ensureSlackRequestsView();
  if (slackReqCache && !force) { renderSlackRequests(); }
  try {
    const [{ data: reqs, error: e1 }, { data: mgrs }] = await Promise.all([
      sb.from("schedule_requests")
        .select("id,stage,status,level,expiry_date,booked_date,booked_time,responded_by,sent_at,responded_at,level_at,note,dm_messages,dm_failed,certificates(type,employees(name,employee_id,department))")
        .eq("market", MARKET).order("sent_at", { ascending: false }).limit(300),
      sb.from("dept_managers").select("slack_user_id,manager_name").eq("market", MARKET),
    ]);
    if (e1) throw e1;
    const names = {}; (mgrs || []).forEach(m => { names[m.slack_user_id] = (m.manager_name || m.slack_user_id).replace(/\s*\(.*\)$/, ""); });
    slackReqCache = { reqs: reqs || [], names };
  } catch (err) {
    slackReqCache = slackReqCache || { reqs: [], names: {}, error: err.message };
    slackReqCache.error = err.message;
  }
  renderSlackRequests();
}

function slackReqBucket(r) {
  if (r.status === "sent") return "open";
  if (r.status === "booked") return "booked";
  return "hr"; // declined, escalated, no manager
}
function renderSlackRequests() {
  const rowsEl = document.getElementById("slackReqRows"); if (!rowsEl || !slackReqCache) return;
  const { reqs, names, error } = slackReqCache;
  const counts = { open: 0, booked: 0, hr: 0, all: reqs.length };
  reqs.forEach(r => counts[slackReqBucket(r)]++);
  const badge = document.getElementById("slackReqBadge");
  if (badge) { badge.textContent = counts.open; badge.classList.toggle("hidden", !counts.open); }
  document.getElementById("slackReqChips").innerHTML = [["open","Waiting for reply"],["hr","With HR"],["booked","Booked"],["all","All"]]
    .map(([f, l]) => `<button type="button" class="chip${f === slackReqFilter ? " active" : ""}${f === "hr" && counts.hr ? " chip-alert" : ""}" data-f="${f}">${l}<span class="chip-count">${counts[f]}</span></button>`).join("");
  if (error && !reqs.length) { rowsEl.innerHTML = `<tr><td colspan="5" class="empty-state">Could not load requests: ${escHtml(error)}</td></tr>`; return; }
  const list = reqs.filter(r => slackReqFilter === "all" || slackReqBucket(r) === slackReqFilter);
  if (!list.length) { rowsEl.innerHTML = `<tr><td colspan="5" class="empty-state">Nothing here right now.</td></tr>`; return; }
  const when = iso => iso ? `${fmtDate(String(iso).slice(0, 10))} ${String(iso).slice(11, 16)}` : "";
  const who = id => escHtml(names[id] || id || "");
  rowsEl.innerHTML = list.map(r => {
    const c = r.certificates || {}; const e = c.employees || {};
    const label = CERTIFICATES[c.type] ? CERTIFICATES[c.type].label : (c.type || "").toUpperCase();
    const what = r.stage === "new" ? `🆕 New joiner ${label}` : `${label} renewal · expires ${fmtDate(r.expiry_date)}`;
    const sent = (r.dm_messages || []).map(d => `<span class="dm ok${d.cc ? " cc" : ""}" title="${d.cc ? "CC copy, " : ""}Delivered ${when(r.sent_at)}">✓ ${who(d.user)}${d.cc ? " (CC)" : ""}</span>`)
      .concat((r.dm_failed || []).map(d => `<span class="dm fail" title="${escHtml(d.error || "")}">✗ ${who(d.user)}</span>`)).join(" ");
    const stage = r.status === "sent" ? (r.level === 2 ? "Backup" : "Leads") : r.status === "escalated" || r.status === "declined" ? "HR" : r.level === 2 ? "Backup" : "Leads";
    let status;
    if (r.status === "booked") status = r.booked_date ? `<span class="badge good">Booked ${fmtDate(r.booked_date)}${r.booked_time ? " · " + fmtTime12(r.booked_time) : ""}</span> <small class="muted">by ${who(r.responded_by) || "portal"}</small>` : `<span class="badge good">Done</span> <small class="muted">${escHtml(r.note || "")}</small>`;
    else if (r.status === "declined") status = `<span class="badge bad">Can't schedule → HR</span> <small class="muted">${who(r.responded_by)}</small>`;
    else if (r.status === "escalated") status = `<span class="badge bad">With HR</span> <small class="muted">${escHtml(r.note === "no manager mapped" ? "no manager set" : "no reply in time")}</small>`;
    else { const hrs = Math.floor((Date.now() - new Date(r.level_at || r.sent_at)) / 36e5); status = `<span class="badge watch">Waiting</span> <small class="muted">${hrs < 1 ? "just sent" : hrs + "h, moves on at 48h"}</small>`; }
    return `<tr><td><strong>${escHtml(e.name || "")}</strong><br><small class="muted">${escHtml(e.employee_id || "")} · ${escHtml(e.department || "")}</small></td>
      <td>${what}<br><small class="muted">Sent ${when(r.sent_at)}</small></td><td class="dm-cell">${sent || '<span class="muted">--</span>'}</td>
      <td>${stage}</td><td>${status}</td></tr>`;
  }).join("");
}

// ── Departments: one list for every dropdown, admins can add from the dropdown ─
const ADD_DEPT = "__add_department__";
function departmentList() {
  if (state.departments && state.departments.length) {
    // keep any department already used by an employee (e.g. from a CSV) so editing them never loses it
    const extra = [...new Set((state.employees || []).map(e => e.department).filter(Boolean))]
      .filter(d => !state.departments.some(x => x.toLowerCase() === d.toLowerCase())).sort();
    return [...state.departments, ...extra];
  }
  const sel = document.querySelector('[id^="employeeForm"] select[name="department"]');
  const fromPage = sel ? [...sel.options].map(o => o.value).filter(v => v && v !== ADD_DEPT) : [];
  return fromPage.length ? fromPage : ["Kitchen", "Dispatch", "Warehouse", "Cafe"];
}
function fillDepartmentSelect(sel) {
  const cur = sel.value;
  const list = departmentList();
  sel.innerHTML = `<option value="">Select</option>` + list.map(d => `<option value="${escHtml(d)}">${escHtml(d)}</option>`).join("")
    + (isEditor && state.departments ? `<option value="${ADD_DEPT}">+ Add department…</option>` : "");
  if (cur && list.includes(cur)) sel.value = cur;
  if (!sel.dataset.deptWired) {
    sel.dataset.deptWired = "1";
    sel.addEventListener("change", () => { if (sel.value === ADD_DEPT) addDepartmentFrom(sel); });
  }
}
function renderDepartmentOptions() {
  document.querySelectorAll('select[name="department"]').forEach(fillDepartmentSelect);
}
async function addDepartmentFrom(sel) {
  sel.value = "";
  const raw = prompt("New department name (e.g. Logistics):");
  const name = (raw || "").trim().replace(/\s+/g, " ");
  if (!name) return;
  const exists = departmentList().find(d => d.toLowerCase() === name.toLowerCase());
  if (exists) { renderDepartmentOptions(); sel.value = exists; showToast(`${exists} already exists.`); return; }
  setSyncState("syncing");
  const { error } = await sb.from("departments").insert({ market: MARKET, name, sort: 100 });
  if (error) { setSyncState("error"); showToast(`Could not add department: ${error.message}`); return; }
  state.departments = [...departmentList(), name];
  setSyncState("idle");
  renderDepartmentOptions(); sel.value = name;
  showToast(`${name} added. Set its managers for Slack requests (see the dept_managers list).`);
}

function renderAll() {
  ensureNewEmployeeButton();
  renderDepartmentOptions();
  ensureSlackRequestsView(); if (!slackReqCache) loadSlackRequests();
  ensureSessionsView(); if (sessionsCache) renderSessions();
  renderDeptFilterOptions(); renderDashboard();
  CERT_TYPES.forEach(renderSectionRows);
}
function renderDeptFilterOptions() {
  const depts = [...new Set(state.employees.map(e=>e.department).filter(Boolean))].sort((a,b)=>a.localeCompare(b));
  CERT_TYPES.forEach(type => {
    const el  = document.getElementById(`employeeDepartmentFilter${SECTION_SUFFIX[type]}`);
    if (!el) return; // section not on this page version
    const cur = el.value || "all";
    el.innerHTML = ['<option value="all">All departments</option>', ...depts.map(d=>`<option value="${escHtml(d)}">${escHtml(d)}</option>`)].join("");
    el.value = depts.includes(cur) ? cur : "all";
  });
}
// Dashboard: "N awaiting Emirates ID" on any gated card, tap to open the waiting list
function renderEidDashNotes() {
  Object.keys((MARKET_CONFIG[MARKET] && MARKET_CONFIG[MARKET].gates) || {}).forEach(type => {
    const h3 = document.querySelector(`#${type}Overview .panel-heading h3`); if (!h3) return;
    let note = h3.querySelector(".eid-note");
    const n = eidPending(type).length;
    if (!note) { note = document.createElement("button"); note.type = "button"; note.className = "eid-note"; h3.appendChild(note);
      note.addEventListener("click", ev => { ev.stopPropagation(); showView(type); renderSectionRows(type); }); }
    note.textContent = `${n} awaiting Emirates ID`;
    note.classList.toggle("hidden", n === 0);
  });
}
function renderDashboard() {
  renderEidDashNotes();
  const sums   = getCertSummaries();
  const by     = countBy(sums,"status");
  // Urgent by REAL status -- includes scheduled items so they show in the scheduled section below
  const urgent = sums.filter(s=>s.rawStatus==="Expired"||s.rawStatus==="Expiring in 30 Days").sort((a,b)=>a.daysLeft-b.daysLeft);
  const uc     = (by.Expired||0)+(by["Expiring in 30 Days"]||0); // excludes scheduled = still needs action
  // Split urgent into unscheduled (needs action) and scheduled (being handled)
  const unscheduled = urgent.filter(s => s.status !== "Scheduled");
  const scheduled   = urgent.filter(s => s.status === "Scheduled");
  document.getElementById("employeeMetric").textContent = state.employees.length;
  document.getElementById("urgentMetric").textContent   = uc;
  document.getElementById("attentionCount").textContent = `${unscheduled.length} items` + (scheduled.length ? ` · ${scheduled.length} scheduled` : ``);
  const pill = document.getElementById("overallStatus");
  pill.textContent = uc ? "Action Needed" : "Compliant"; pill.classList.toggle("risk", Boolean(uc));
  CERT_TYPES.forEach(type => {
    if (!document.getElementById(`${type}ValidMetric`)) return; // card not on this page version: skip, don't break the dashboard
    const typeSums = state.employees.filter(e=>certApplies(e,type)).map(e=>getCertSummary(e,type));
    // Count by REAL status (expiry-date based) -- scheduling never moves a cert out of these boxes
    const tb = countBy(typeSums,"rawStatus");
    document.getElementById(`${type}ValidMetric`).textContent   = tb.Valid||0;
    document.getElementById(`${type}NinetyMetric`).textContent  = tb["Expiring in 90 Days"]||0;
    document.getElementById(`${type}ThirtyMetric`).textContent  = tb["Expiring in 30 Days"]||0;
    document.getElementById(`${type}ExpiredMetric`).textContent = tb.Expired||0;
    document.getElementById(`${type}MissingMetric`).textContent = tb.Missing||0;
    // Scheduled = certs with a renewal date set (overlaps with the counts above)
    document.getElementById(`${type}ScheduledMetric`).textContent = typeSums.filter(s => s.scheduledDate && s.rawStatus !== "Valid").length;
  });

  const allDashRows = [
    ...unscheduled.map(s => `<tr>
      <td>${escHtml(s.emp.name)}<br><small>${escHtml(s.emp.employeeId)}</small></td>
      <td>${escHtml(s.cert.label)}</td>
      <td>${fmtDate(s.expiryDate)}</td>
      <td>${badge(s.rawStatus, s.scheduledDate)}</td>
      <td>${canSchedule() ? `<button class="schedule-btn" type="button" data-action="schedule-cert" data-eid="${s.emp.id}" data-type="${s.type}">📅 Schedule</button>` : ""}</td>
    </tr>`),
    ...(scheduled.length ? [`<tr><td colspan="5" class="dash-section-divider">📅 Scheduled renewals (${scheduled.length})</td></tr>`] : []),
    ...scheduled.map(s => `<tr class="scheduled-row">
      <td>${escHtml(s.emp.name)}<br><small>${escHtml(s.emp.employeeId)}</small></td>
      <td>${escHtml(s.cert.label)}</td>
      <td>${fmtDate(s.expiryDate)}</td>
      <td>${badge(s.status, s.scheduledDate, s.record && s.record.scheduledTime)}</td>
      <td><span class="schedule-note-inline">${s.scheduleNote ? escHtml(s.scheduleNote) : "--"}</span></td>
    </tr>`),
  ];
  setRows("attentionRows", allDashRows, 5, "No urgent renewals.");
  const grouped = sums.reduce((g,s)=>{
    const d=s.emp.department||"Unassigned"; g[d]||={d,total:0,urgent:0,warn:0};
    g[d].total++; if(s.status==="Expired"||s.status==="Expiring in 30 Days")g[d].urgent++; if(s.status==="Expiring in 90 Days")g[d].warn++;
    return g;
  },{});
  document.getElementById("departmentRiskList").innerHTML=Object.values(grouped).sort((a,b)=>b.urgent-a.urgent).map(x=>
    `<div class="risk-item"><strong>${escHtml(x.d)}</strong><span>${x.urgent} urgent · ${x.warn} due soon · ${x.total} total</span></div>`
  ).join("")||'<div class="empty-state">No records yet.</div>';
}
// Set a status filter even if the hidden <select> is missing that option (older index.html)
function setStatusFilter(select, val) {
  if (!select) return;
  if (![...select.options].some(o => o.value === val)) {
    const opt = document.createElement("option"); opt.value = val; opt.textContent = val; select.appendChild(opt);
  }
  select.value = val;
}

// ── Status chips: one tap filters, counts always visible ─────────────────────
function renderStatusChips(type, sfx, baseEmps, active) {
  const select = document.getElementById(`employeeStatusFilter${sfx}`);
  if (!select) return;
  select.classList.add("status-select-hidden");
  let row = document.getElementById(`statusChips${sfx}`);
  if (!row) {
    row = document.createElement("div");
    row.id = `statusChips${sfx}`;
    row.className = "chip-row status-chips";
    const heading = select.closest(".panel-heading");
    if (heading) heading.insertAdjacentElement("afterend", row);
    row.addEventListener("click", ev => {
      const chip = ev.target.closest("[data-stat]"); if (!chip) return;
      setStatusFilter(select, chip.dataset.stat);
      renderSectionRows(type);
    });
  }
  const sums = baseEmps.map(e => getCertSummary(e, type));
  const count = st => sums.filter(s => matchesStatus(s, st)).length;
  const chips = [
    ["all", "All"], ["Expired", "Expired"], ["Expiring", "Expiring"],
    ["Missing", "No dates"], ["NoFile", "No certificate file"], ["Scheduled", "Scheduled"], ["Valid", "Valid"],
  ];
  row.innerHTML = chips.map(([val, label]) => {
    const c = count(val);
    const tone = val === "Expired" && c ? " chip-alert" : "";
    return `<button type="button" class="chip${val === active ? " active" : ""}${tone}" data-stat="${val}">${label}<span class="chip-count">${c}</span></button>`;
  }).join("");
}

// ── Dashboard tiles jump straight to the filtered list ───────────────────────
function jumpToSection(type, stat) {
  const sfx = SECTION_SUFFIX[type]; if (!sfx) return;
  setStatusFilter(document.getElementById(`employeeStatusFilter${sfx}`), stat);
  showView(type);
  renderSectionRows(type);
}
document.addEventListener("click", ev => {
  const tile = ev.target.closest(".cert-overview-panel .cert-stat");
  if (!tile) return;
  const panel = tile.closest(".cert-overview-panel");
  const type  = panel && panel.id ? panel.id.replace("Overview", "") : "";
  if (!CERT_TYPES.includes(type)) return;
  const map = { good: "Valid", watch: "Expiring", warn: "Expiring", bad: "Expired", neutral: "Missing", sched: "Scheduled" };
  const cls = Object.keys(map).find(k => tile.classList.contains(k));
  if (cls) jumpToSection(type, map[cls]);
});

// ── Add employee form lives behind one green button ──────────────────────────
function setEmployeeFormOpen(type, open) {
  const sfx  = SECTION_SUFFIX[type] || Object.assign({}, MARKET_CONFIG.UAE.sectionSuffix, MARKET_CONFIG.Qatar.sectionSuffix)[type];
  const form = document.getElementById(`employeeForm${sfx}`);
  const btn  = document.getElementById(`showAddEmployee${sfx}`);
  if (!form) return;
  form.classList.toggle("hidden", !open);
  if (btn) { btn.textContent = open ? "Close" : "+ Add employee"; btn.className = open ? "secondary-btn" : "primary-btn"; }
  if (open) {
    document.getElementById(`bulkCertSection${sfx}`)?.classList.add("hidden");
    document.getElementById(`bulkEmpSection${sfx}`)?.classList.add("hidden");
  }
}

// ── "Waiting for Emirates ID" panel (OHC) ─────────────────────────────────────
function renderEidPanel(type, sfx) {
  const register = document.getElementById(`staffRows${sfx}`)?.closest(".panel");
  if (!register) return;
  let panel = document.getElementById(`eidPending${sfx}`);
  if (!isGated(type)) { if (panel) panel.remove(); return; }
  const list = eidPending(type).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  if (!panel) {
    panel = document.createElement("section");
    panel.id = `eidPending${sfx}`;
    panel.className = "panel eid-panel";
    register.parentElement.insertBefore(panel, register);
    panel.addEventListener("click", async ev => {
      const nn = ev.target.closest("[data-no-need]");
      if (nn) { // stays in BFS, never goes to OHC (Undo brings them back)
        const emp = state.employees.find(x => x.id === nn.dataset.noNeed);
        const undo = nn.dataset.undo === "1";
        if (!emp || !canConfirmEid()) return;
        if (!undo && !confirm(`${emp.name} doesn't need an OHC?\n\nThey stay in BFS but won't appear in OHC, its counts or Slack requests. You can undo this below the list.`)) return;
        nn.disabled = true; setSyncState("syncing");
        try {
          const { error } = await sb.from("employees").update(undo
            ? { ohc_not_needed: false, ohc_not_needed_at: null, ohc_not_needed_by: null }
            : { ohc_not_needed: true, ohc_not_needed_at: new Date().toISOString(), ohc_not_needed_by: (session && session.email) || "" }).eq("id", emp.id);
          if (error) throw error;
          emp.ohcNotNeeded = !undo;
          setSyncState("idle"); renderAll();
          showToast(undo ? `${emp.name} is back on the Emirates ID waiting list.` : `${emp.name}: no OHC needed. Still in BFS.`);
        } catch (err) { setSyncState("error"); nn.disabled = false; showToast(`Could not update: ${err.message}`); }
        return;
      }
      const av = ev.target.closest("[data-ohc-available]");
      if (av) { // already holds a valid OHC card: no Slack request, enter the card details instead
        const emp = state.employees.find(x => x.id === av.dataset.ohcAvailable);
        if (!emp || !canConfirmEid()) return;
        av.disabled = true; setSyncState("syncing");
        try { await confirmEid(emp.id, false, true); setSyncState("idle"); renderAll(); openCertModal(emp.id, type); showToast(`${emp.name} moved to OHC. Enter their OHC card details.`); }
        catch (err) { setSyncState("error"); av.disabled = false; showToast(`Could not update: ${err.message}`); }
        return;
      }
      const btn = ev.target.closest("[data-confirm-eid]"); if (!btn) return;
      const emp = state.employees.find(x => x.id === btn.dataset.confirmEid);
      if (!emp || !confirm(`${emp.name} has their Emirates ID?\n\nThey'll move into the OHC list, and their supervisors get a Slack message to pick an OHC appointment date.`)) return;
      btn.disabled = true; setSyncState("syncing");
      try { const note = await confirmEid(emp.id, false); setSyncState("idle"); renderAll(); showToast(`${emp.name} moved to OHC.${note || ""}`); }
      catch (err) { setSyncState("error"); btn.disabled = false; showToast(`Could not confirm: ${err.message}`); }
    });
  }
  const noNeed = state.employees.filter(e => e.ohcNotNeeded && empBelongsInSection(e, type)).sort((a, b) => a.name.localeCompare(b.name));
  panel.classList.toggle("hidden", list.length === 0 && noNeed.length === 0);
  const can = canConfirmEid();
  panel.innerHTML = `
    <div class="panel-heading"><h3>Waiting for Emirates ID <span class="chip-count">${list.length}</span></h3>
      <span class="muted">New joiners join OHC once ${can ? "you confirm" : "HSE confirms"} their Emirates ID.</span></div>
    ${list.length ? "" : `<p class="eid-empty muted">Nobody waiting right now.</p>`}
    <div class="table-wrap${list.length ? "" : " hidden"}"><table><thead><tr><th>Name</th><th>ID</th><th>Dept</th><th>Added</th><th></th></tr></thead><tbody>
    ${list.map(e => `<tr><td><strong>${escHtml(e.name)}</strong></td><td>${escHtml(e.employeeId)}</td><td>${escHtml(e.department)}</td>
      <td class="date-cell">${e.createdAt ? fmtDate(String(e.createdAt).slice(0, 10)) : "--"}</td>
      <td class="eid-actions">${can ? `<button class="secondary-btn eid-btn" type="button" data-confirm-eid="${e.id}">✓ Emirates ID received</button>
          <button class="secondary-btn eid-btn" type="button" data-ohc-available="${e.id}" title="Already has a valid OHC card: no Slack request, enter the card details">OHC available</button>` : `<span class="badge neutral">Waiting</span>`}
        ${can ? `<button class="text-btn" type="button" data-no-need="${e.id}">No need</button>` : ""}</td></tr>`).join("")}
    </tbody></table></div>
    ${noNeed.length ? `<details class="eid-noneed"><summary>Marked no need <span class="chip-count">${noNeed.length}</span></summary>
      <div class="eid-noneed-list">${noNeed.map(e => `<span class="eid-noneed-item"><strong>${escHtml(e.name)}</strong> <small class="muted">${escHtml(e.employeeId)} · ${escHtml(e.department)}</small>
        ${can ? `<button class="text-btn" type="button" data-no-need="${e.id}" data-undo="1">Undo</button>` : ""}</span>`).join("")}</div></details>` : ""}`;
}

function renderSectionRows(type) {
  const sfx  = SECTION_SUFFIX[type];
  // Section missing from index.html (e.g. app.js updated before index.html): skip it instead of blanking every list
  if (!sfx || !document.getElementById(`staffRows${sfx}`) || !document.getElementById(`employeeSearch${sfx}`)) return;
  renderEidPanel(type, sfx);
  const q    = document.getElementById(`employeeSearch${sfx}`).value.trim().toLowerCase();
  const dept = document.getElementById(`employeeDepartmentFilter${sfx}`).value;
  const stat = document.getElementById(`employeeStatusFilter${sfx}`).value;
  const emps = state.employees.filter(e => {
    if (!certApplies(e,type)) return false;
    const s = getCertSummary(e,type);
    return [e.name,e.employeeId,e.department].join(" ").toLowerCase().includes(q)
      && (dept==="all"||e.department===dept)
      && matchesStatus(s, stat);
  });
  // Everyone in this section who matches search + department (status chips count from here)
  const baseEmps = state.employees.filter(e => certApplies(e,type)
    && [e.name,e.employeeId,e.department].join(" ").toLowerCase().includes(q)
    && (dept==="all"||e.department===dept));
  const sectionTotal = state.employees.filter(e => certApplies(e,type)).length;
  const emptyMsg = sectionTotal === 0
    ? `Nobody on the ${CERTIFICATES[type].label} list yet. Tap <strong>+ Add employee</strong> or import a CSV to get going.`
    : "No matches here. Try another filter or clear the search.";
  renderStatusChips(type, sfx, baseEmps, stat);
  // Bulk schedule bar (shown above table when employees selected)
  const barId = `bulkBar${sfx}`;
  let bar = document.getElementById(barId);
  if (!bar) {
    bar = document.createElement("div");
    bar.id = barId;
    bar.className = "bulk-schedule-bar hidden";
    bar.innerHTML = `<span class="bulk-count">0 employees selected</span>
      <button class="primary-btn" type="button" onclick="openBulkScheduleModal()">📅 Bulk Schedule</button>
      <button class="ghost-btn bulk-deselect-all" type="button">Deselect all</button>`;
    const tableWrap = document.getElementById(`staffRows${sfx}`)?.closest(".table-wrap") || document.getElementById(`staffRows${sfx}`)?.parentElement;
    if (tableWrap) tableWrap.parentElement.insertBefore(bar, tableWrap);
    bar.querySelector(".bulk-deselect-all").addEventListener("click", () => {
      bulkSelectedEmpIds.clear(); updateBulkScheduleBar(); CERT_TYPES.forEach(renderSectionRows);
    });
  }

  // Update select-all header checkbox
  const allChkEl = document.getElementById(`selectAll${sfx}`);
  if (allChkEl) {
    const allChecked = emps.length > 0 && emps.every(e => bulkSelectedEmpIds.has(e.id));
    allChkEl.checked = allChecked;
    allChkEl.indeterminate = !allChecked && emps.some(e => bulkSelectedEmpIds.has(e.id));
    allChkEl.onchange = (ev) => toggleSelectAll(type, ev.target.checked);
  }

  setRows(`staffRows${sfx}`, emps.map(e=>{
    const s = getCertSummary(e,type);
    const checked = bulkSelectedEmpIds.has(e.id) ? "checked" : "";
    const checkCell = canSchedule()
      ? `<td class="bulk-check-cell"><input type="checkbox" class="bulk-checkbox" ${checked} onchange="toggleBulkSelect('${e.id}',this.checked,this)" aria-label="Select ${escHtml(e.name)}"></td>`
      : `<td class="bulk-check-cell"></td>`;
    const uploadBtn = isEditor && !s.record.file
      ? `<button class="upload-cert-btn" title="Upload ${CERTIFICATES[type].label} file" data-action="upload-cert" data-eid="${e.id}" data-type="${type}">＋</button>` : "";
    const scheduleBtn = canSchedule() && s.status !== "Valid"
      ? `<button class="schedule-btn ${s.status==="Scheduled"?"scheduled-active":""}" title="${s.status==="Scheduled"?`Scheduled: ${fmtDate(s.scheduledDate)}`:"Schedule renewal"}" data-action="schedule-cert" data-eid="${e.id}" data-type="${type}">${s.status==="Scheduled"?"Reschedule":"📅 Schedule"}</button>` : "";
    const editorActions = isEditor ? `
      <button class="text-btn" data-action="edit-emp" data-id="${e.id}" data-section="${type}">Edit</button>
      <button class="text-btn danger" data-action="del-emp" data-id="${e.id}" data-section="${type}">Remove</button>` : "";
    return `<tr class="${bulkSelectedEmpIds.has(e.id) ? "bulk-selected-row" : ""}">
      ${checkCell}
      <td><strong>${escHtml(e.name)}</strong></td><td>${escHtml(e.employeeId)}</td><td>${escHtml(e.department)}</td>
      <td>
        ${isEditor?`<button class="cert-status-btn" data-action="edit-cert" data-eid="${e.id}" data-type="${type}">${badge(s.status,s.scheduledDate,s.record&&s.record.scheduledTime)}</button>`:badge(s.status,s.scheduledDate,s.record&&s.record.scheduledTime)}
        ${scheduleBtn}
      </td>
      <td class="date-cell">${fmtDate(s.issueDate)}</td><td class="expiry-cell">${fmtDate(s.expiryDate)}${expiryHint(s.expiryDate)}</td>
      <td class="cert-file-cell">
        ${uploadBtn ? uploadBtn : fileLink(s.record.file)}
        ${isEditor&&s.record.file?`<button class="icon-btn danger" title="Remove certificate file (keeps dates)" data-action="del-cert" data-eid="${e.id}" data-type="${type}">🗑</button>`:""}
      </td>
      ${isEditor?`<td class="row-actions editor-only">${editorActions}</td>`:""}
    </tr>`;
  }), isEditor?9:8, emptyMsg);
}
// ── Certificate logic ──────────────────────────────────────────────────────────
function getCertSummaries() { return state.employees.flatMap(e=>CERT_TYPES.filter(t=>certApplies(e,t)).map(t=>getCertSummary(e,t))); }
function getCertSummary(emp,type) {
  const cert=CERTIFICATES[type], record=emp.certificates[type]||{};
  const issueDate=record.issueDate||"", expiryDate=record.expiryDate||(issueDate?calcExpiry(issueDate,cert.validYears):"");
  const daysLeft=expiryDate?daysUntil(expiryDate):Infinity;
  const rawStatus=certStatus(expiryDate);
  const scheduledDate=record.scheduledDate||"";
  const scheduleNote=record.scheduleNote||"";
  const status=effectiveStatus(rawStatus, scheduledDate);
  return {emp,type,cert,record,issueDate,expiryDate,daysLeft,rawStatus,status,scheduledDate,scheduleNote};
}
function certStatus(exp){if(!exp)return"Missing";const d=daysUntil(exp);if(d<0)return"Expired";if(d<=30)return"Expiring in 30 Days";if(d<=90)return"Expiring in 90 Days";return"Valid";}
// Returns "Scheduled" if a scheduledDate is set and cert is not Valid
function effectiveStatus(status, scheduledDate) {
  if (status === "Valid") return "Valid";
  if (scheduledDate) return "Scheduled";
  return status;
}
function daysUntil(ds){const t=d=>new Date(d.getFullYear(),d.getMonth(),d.getDate());return Math.ceil((t(new Date(`${ds}T00:00:00`))-t(new Date()))/86400000);}
function calcExpiry(issue,years){const d=new Date(`${issue}T00:00:00`);d.setFullYear(d.getFullYear()+years);return d.toISOString().slice(0,10);}
function summaryToItem(s){return{employeeName:s.emp.name,employeeId:s.emp.employeeId,department:s.emp.department,certType:s.cert.label,status:s.status,expiryDate:s.expiryDate||null,daysLeft:isFinite(s.daysLeft)?s.daysLeft:null};}
function getAlertItems(){return getCertSummaries().filter(s=>s.status!=="Missing"&&s.status!=="Scheduled"&&s.status!=="Valid"&&(s.daysLeft<0||s.daysLeft<=state.settings.reminderDays)).sort((a,b)=>a.daysLeft-b.daysLeft);}

// ── CSV import ─────────────────────────────────────────────────────────────────
async function importFromCsv(text) {
  const allRows = parseCsv(text).filter(r => r.some(c => c.trim()));
  if (allRows.length < 2) return { added: 0, updated: 0, skipped: 0 };
  const hdrs = allRows[0].map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const dataRows = allRows.slice(1);
  const getCol = (row, k) => { const i = hdrs.indexOf(k); return i >= 0 ? (row[i] || "").trim() : ""; };
  showProgressToast("Parsing " + dataRows.length + " rows...", 5);
  const empMap = new Map();
  let skipped = 0, addedCount = 0, updatedCount = 0;
  for (const raw of dataRows) {
    const row = [...raw]; while (row.length < hdrs.length) row.push("");
    const empId = getCol(row,"employeeid"), name = getCol(row,"name"), dept = getCol(row,"department");
    if (!empId || !name || !dept) { skipped++; continue; }
    const certDates = {};
    CERT_TYPES.forEach(t => { const d = parseDate(getCol(row, t + "issuedate")); if (d) certDates[t] = d; });
    const existing = state.employees.find(e => e.employeeId.toLowerCase() === empId.toLowerCase());
    const createdAt = existing?.createdAt || new Date().toISOString();
    const empRow = { name, employee_id: empId, department: dept, market: MARKET, created_at: createdAt, updated_at: new Date().toISOString() };
    empMap.set(empId.toLowerCase(), { empRow, certDates, isNew: !existing });
  }
  const allEntries = [...empMap.values()];
  if (!allEntries.length) return { added: 0, updated: 0, skipped };
  allEntries.forEach(e => e.isNew ? addedCount++ : updatedCount++);
  const BATCH = 200, empIdToDbId = {};
  showProgressToast("Writing " + allEntries.length + " employees...", 30);
  for (let i = 0; i < allEntries.length; i += BATCH) {
    const chunk = allEntries.slice(i, i + BATCH).map(e => e.empRow);
    const pct = 30 + Math.round((i / allEntries.length) * 40);
    showProgressToast("Writing employees " + (i+1) + "-" + Math.min(i+BATCH,allEntries.length) + " of " + allEntries.length + "...", pct);
    const { data: upserted, error } = await sb.from("employees")
      .upsert(chunk, { onConflict: "employee_id" }).select("id, employee_id");
    if (error) throw new Error("Employee upsert failed: " + error.message);
    (upserted || []).forEach(r => { empIdToDbId[r.employee_id.toLowerCase()] = r.id; });
  }
  const certRows = [];
  for (const { empRow, certDates } of allEntries) {
    const realId = empIdToDbId[empRow.employee_id.toLowerCase()];
    if (!realId) continue;
    CERT_TYPES.forEach(type => {
      if (certDates[type]) certRows.push({ employee_id: realId, type, market: MARKET,
        issue_date: certDates[type], expiry_date: calcExpiry(certDates[type], CERTIFICATES[type].validYears),
        updated_at: new Date().toISOString() });
    });
    const cfg = MARKET_CONFIG[MARKET];
    if (cfg && cfg.certGroups) {
      cfg.certGroups.forEach(group => {
        const groupHasData = group.some(t => certDates[t]);
        if (!groupHasData) return;
        group.forEach(sibling => {
          if (certDates[sibling]) return;
          certRows.push({ employee_id: realId, type: sibling, market: MARKET,
            issue_date: null, expiry_date: null, updated_at: new Date().toISOString() });
        });
      });
    }
  }
  if (certRows.length > 0) {
    showProgressToast("Writing " + certRows.length + " certificate records...", 75);
    for (let i = 0; i < certRows.length; i += BATCH) {
      const { error } = await sb.from("certificates").upsert(certRows.slice(i,i+BATCH), { onConflict: "employee_id,type" });
      if (error) throw new Error("Certificate upsert failed: " + error.message);
    }
  }
  // Anyone imported with an OHC issue date already has an Emirates ID
  try {
    const withOhc = allEntries.filter(x => x.certDates && x.certDates.ohc).map(x => empIdToDbId[x.empRow.employee_id.toLowerCase()]).filter(Boolean);
    for (let i = 0; i < withOhc.length; i += 200) {
      await sb.from("employees").update({ eid_confirmed: true, eid_confirmed_at: new Date().toISOString(), eid_confirmed_by: "auto: has OHC" }).in("id", withOhc.slice(i, i + 200));
    }
  } catch (e) { console.warn("eid confirm on import", e); }
  showProgressToast("Reloading data...", 90);
  await loadFromSupabase();
  setSyncState("idle");
  return { added: addedCount, updated: updatedCount, skipped };
}

function downloadTemplate(type) {
  const certCols = CERT_TYPES.map(t => t + "IssueDate");
  const cols = ["employeeId","name","department"].concat(certCols);
  const ex   = ["EMP-1001","Sample Employee","Kitchen"].concat(CERT_TYPES.map(() => "2026-01-15"));
  const slug = MARKET.toLowerCase().replace(/\s+/g, "-");
  downloadFile(slug + "-certs-template-" + today() + ".csv",
    [cols,ex].map(r => r.map(csvEsc).join(",")).join("\n"), "text/csv;charset=utf-8;");
}

// ── PDF export ─────────────────────────────────────────────────────────────────
function exportPDF() {
  if (!window.jspdf?.jsPDF) { showToast("PDF library still loading -- try again."); return; }
  const {jsPDF}=window.jspdf, doc=new jsPDF({unit:"pt",format:"a4"});
  const pageW=doc.internal.pageSize.getWidth(), margin=40; let y=50;

  // ── Header ──────────────────────────────────────────────────────────────────
  doc.setFont("helvetica","bold");doc.setFontSize(20);doc.setTextColor(17,24,39);doc.text("CALO",margin,y);
  doc.setFontSize(11);doc.setFont("helvetica","normal");doc.setTextColor(107,114,128);doc.text((MARKET_CONFIG[MARKET] ? MARKET_CONFIG[MARKET].navLabel : MARKET) + " Compliance Portal",margin,y+16);
  doc.setFontSize(14);doc.setFont("helvetica","bold");doc.setTextColor(17,24,39);doc.text("Staff Certificate Compliance Report -- " + MARKET,margin,y+40);
  doc.setFontSize(9);doc.setFont("helvetica","normal");doc.setTextColor(107,114,128);doc.text(`Generated: ${fmtDate(today())}`,margin,y+56);y+=80;

  // ── Collect data ─────────────────────────────────────────────────────────────
  const sums=getCertSummaries();
  const typeCounts = Object.fromEntries(CERT_TYPES.map(t=>[t, countBy(state.employees.filter(e=>certApplies(e,t)).map(e=>getCertSummary(e,t)),"status")]));
  const scheduledSums = sums.filter(s=>s.status==="Scheduled");
  const unhandled     = sums.filter(s=>["Expired","Expiring in 30 Days","Expiring in 90 Days","Missing"].includes(s.rawStatus)&&!s.scheduledDate);
  const uc = (sums.filter(s=>s.rawStatus==="Expired"||s.rawStatus==="Expiring in 30 Days").length);

  // ── Executive summary tiles ──────────────────────────────────────────────────
  doc.setFontSize(11);doc.setFont("helvetica","bold");doc.setTextColor(17,24,39);doc.text("EXECUTIVE SUMMARY",margin,y);y+=14;
  const tiles=[
    {label:"TOTAL EMPLOYEES",   value:state.employees.length},
    ...CERT_TYPES.flatMap(t=>{const L=CERTIFICATES[t].label,b=typeCounts[t];return[
      {label:`${L} VALID`,        value:b.Valid||0},
      {label:`${L} EXPIRING 30D`, value:b["Expiring in 30 Days"]||0},
      {label:`${L} EXPIRED`,      value:b.Expired||0},
    ];}),
    {label:"ACTION NEEDED",     value:uc},
    {label:"SCHEDULED RENEWALS",value:scheduledSums.length},
    {label:"UNHANDLED",         value:unhandled.length},
  ];
  const tc=5,gap=8,tH=52,tW=(pageW-margin*2-gap*(tc-1))/tc;
  tiles.forEach((t,i)=>{
    const col=i%tc,row=Math.floor(i/tc),x=margin+col*(tW+gap),ty=y+row*(tH+gap);
    const isUrgent=t.label==="ACTION NEEDED"||t.label==="UNHANDLED";
    const isGood=t.label==="SCHEDULED RENEWALS";
    doc.setDrawColor(226,230,236);
    if(isUrgent){doc.setFillColor(254,226,226);}else if(isGood){doc.setFillColor(220,252,231);}else{doc.setFillColor(248,250,252);}
    doc.roundedRect(x,ty,tW,tH,4,4,"FD");
    doc.setFontSize(6.5);doc.setFont("helvetica","bold");
    if(isUrgent){doc.setTextColor(185,28,28);}else if(isGood){doc.setTextColor(21,128,61);}else{doc.setTextColor(107,114,128);}
    doc.text(t.label,x+8,ty+16,{maxWidth:tW-16});
    doc.setFontSize(18);doc.setFont("helvetica","bold");
    if(isUrgent){doc.setTextColor(185,28,28);}else if(isGood){doc.setTextColor(21,128,61);}else{doc.setTextColor(17,24,39);}
    doc.text(String(t.value),x+8,ty+38);
  });
  y+=Math.ceil(tiles.length/tc)*(tH+gap)+18;

  // ── One-page report: needs-action list, trimmed to fit this page ────────────
  const pageH = doc.internal.pageSize.getHeight();
  const ROW_H = 18, HEAD_H = 20, FOOT = 60;
  if (unhandled.length > 0) {
    doc.setFontSize(11);doc.setFont("helvetica","bold");doc.setTextColor(185,28,28);
    doc.text(`Needs Immediate Action (${unhandled.length})`,margin,y);
    const room = Math.max(0, Math.floor((pageH - FOOT - (y + 8) - HEAD_H - 16) / ROW_H));
    const sorted = unhandled.sort((a,b)=>a.daysLeft-b.daysLeft);
    const shown = sorted.slice(0, room);
    doc.autoTable({
      startY:y+8, margin:{left:margin,right:margin,bottom:FOOT},
      head:[["Name","ID","Department","Certificate","Status","Expiry Date","Days"]],
      body:shown.map(s=>[
        s.emp.name, s.emp.employeeId, s.emp.department,
        s.cert.label, s.rawStatus, fmtDate(s.expiryDate),
        isFinite(s.daysLeft)?(s.daysLeft<0?`${Math.abs(s.daysLeft)}d overdue`:`${s.daysLeft}d left`):"--"
      ]),
      styles:{fontSize:8,cellPadding:5,overflow:"ellipsize"},
      headStyles:{fillColor:[185,28,28],textColor:255,fontStyle:"bold"},
      columnStyles:{4:{textColor:[185,28,28],fontStyle:"bold"},6:{textColor:[185,28,28]}},
      theme:"grid"
    });
    y = doc.lastAutoTable.finalY + 14;
    if (sorted.length > shown.length) {
      doc.setFontSize(9);doc.setFont("helvetica","normal");doc.setTextColor(107,114,128);
      doc.text(`+ ${sorted.length - shown.length} more in the portal.`,margin,y);
    }
  } else {
    doc.setFontSize(11);doc.setFont("helvetica","bold");doc.setTextColor(21,128,61);
    doc.text("All clear. Nothing expired or due in the next 30 days.",margin,y);
  }

  // Keep it to a single page no matter what
  while (doc.internal.getNumberOfPages() > 1) doc.deletePage(doc.internal.getNumberOfPages());

  // ── Footer ───────────────────────────────────────────────────────────────────
  doc.setPage(1);
  doc.setFontSize(8);doc.setTextColor(156,163,175);
  doc.text(`${MARKET_CONFIG[MARKET] ? MARKET_CONFIG[MARKET].navLabel : MARKET} Compliance Portal · Confidential`,pageW/2,pageH-20,{align:"center"});
  doc.save(`${MARKET.toLowerCase()}-kitchen-compliance-${today()}.pdf`);
  showToast("PDF report ready.");
}

// ── Utilities ──────────────────────────────────────────────────────────────────
function createEmptyCertificates(){return Object.fromEntries(CERT_TYPES.map(t=>[t,{}]));}
function formData(form){return Object.fromEntries(new FormData(form).entries());}
function setRows(id,rows,cols,empty){document.getElementById(id).innerHTML=rows.length?rows.join(""):`<tr><td colspan="${cols}" class="empty-state">${empty}</td></tr>`;}
function countBy(arr,key){return arr.reduce((c,i)=>{c[i[key]]=(c[i[key]]||0)+1;return c;},{});}
function fmtTime12(t){ if(!t) return ""; const [h,m]=t.split(":").map(Number); return `${((h+11)%12)+1}:${String(m).padStart(2,"0")} ${h<12?"AM":"PM"}`; }
function badge(status, scheduledDate="", scheduledTime=""){
  const at = scheduledTime ? ` · ${fmtTime12(scheduledTime)}` : "";
  if(status==="Scheduled") return`<span class="badge scheduled" title="Scheduled for ${fmtDate(scheduledDate)}${at}">📅 ${fmtDate(scheduledDate)}${at}</span>`;
  const cls=status==="Valid"?"good":status==="Expiring in 90 Days"?"watch":status==="Expiring in 30 Days"?"warn":status==="Missing"?"neutral":"bad";
  // Plain words people act on; the exact days sit under the expiry date
  const label=status==="Expiring in 30 Days"?"Renew now":status==="Expiring in 90 Days"?"Renew soon":status;
  return`<span class="badge ${cls}" title="${escHtml(status)}">${escHtml(label)}</span>`;
}
const _MON=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
function fmtDate(v){if(!v)return"--";const d=new Date(`${v}T00:00:00`);if(isNaN(d))return"--";return String(d.getDate()).padStart(2,"0")+" "+_MON[d.getMonth()]+" "+d.getFullYear();}
// Short, human hint under an expiry date: "in 3 months", "in 12 days", "5 days overdue"
function expiryHint(v){
  if(!v) return "";
  const d = daysUntil(v);
  let txt, cls;
  if (d < 0)        { txt = Math.abs(d) + (Math.abs(d)===1?" day":" days") + " overdue"; cls = "hint-bad"; }
  else if (d === 0) { txt = "expires today"; cls = "hint-bad"; }
  else if (d <= 30) { txt = "in " + d + (d===1?" day":" days"); cls = "hint-warn"; }
  else if (d <= 90) { txt = "in " + d + " days"; cls = "hint-watch"; }
  else              { const m = Math.round(d/30); txt = "in " + m + (m===1?" month":" months"); cls = "hint-ok"; }
  return `<small class="days-hint ${cls}">${txt}</small>`;
}
// One place that decides if a cert summary matches a status filter value
function matchesStatus(s, stat){
  if (stat === "all") return true;
  if (stat === "Expiring") return s.status === "Expiring in 30 Days" || s.status === "Expiring in 90 Days";
  if (stat === "Scheduled") return Boolean(s.scheduledDate) && s.rawStatus !== "Valid";
  if (stat === "NoFile") return !(s.record && s.record.file); // no certificate PDF uploaded yet
  return s.status === stat;
}
function fmtDays(d){if(!isFinite(d))return"not recorded";if(d<0)return`${Math.abs(d)} days overdue`;if(d===0)return"expires today";return`${d} days remaining`;}
function escHtml(v){return String(v??"").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&#039;");}
function escAttr(v){return String(v??"").replace(/'/g,"&#039;").replace(/"/g,"&quot;");}
function toDataUrl(file){return new Promise((res,rej)=>{const r=new FileReader();r.onload=()=>res(r.result);r.onerror=()=>rej(r.error);r.readAsDataURL(file);});}
function downloadFile(name,content,type){const a=Object.assign(document.createElement("a"),{href:URL.createObjectURL(new Blob([content],{type})),download:name});a.click();URL.revokeObjectURL(a.href);}
function parseCsv(text){const rows=[];let row=[],cell="",inQ=false;for(let i=0;i<text.length;i++){const c=text[i],n=text[i+1];if(c==='"'&&inQ&&n==='"'){cell+='"';i++;}else if(c==='"'){inQ=!inQ;}else if(c===","&&!inQ){row.push(cell);cell="";}else if((c==="\n"||c==="\r")&&!inQ){if(c==="\r"&&n==="\n")i++;row.push(cell);rows.push(row);row=[];cell="";}else{cell+=c;}}row.push(cell);rows.push(row);return rows;}
function csvEsc(v){const s=String(v??"");return/[,"\n\r]/.test(s)?`"${s.replaceAll('"','""')}"`  :s;}
function parseDate(v){if(!v||!String(v).trim())return null;const s=String(v).trim();if(/^\d{4}-\d{2}-\d{2}$/.test(s)){const d=new Date(`${s}T00:00:00`);return isNaN(d)?null:s;}const ey=yy=>{const n=parseInt(yy,10);return String(n<=29?2000+n:1900+n);};const nm=s.match(/^(\d{1,2})[\s\-\/]([A-Za-z]{3,9})[\s\-\/,]*(\d{2,4})$/);if(nm){const[,dd,mon,ry]=nm;const yyyy=ry.length===2?ey(ry):ry;const d=new Date(`${dd} ${mon} ${yyyy}`);if(!isNaN(d))return d.toISOString().slice(0,10);}const dmy=s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})$/);if(dmy){const[,dd,mm,ry]=dmy;const yyyy=ry.length===2?ey(ry):ry;const iso=`${yyyy}-${mm.padStart(2,"0")}-${dd.padStart(2,"0")}`;const d=new Date(`${iso}T00:00:00`);if(!isNaN(d))return iso;}const d=new Date(s);if(!isNaN(d))return d.toISOString().slice(0,10);return null;}
function today(){return new Date().toISOString().slice(0,10);}
function showToast(msg){
  // hide progress toast first
  const pt = document.getElementById("progressToast");
  if (pt) pt.classList.remove("visible");
  toast.textContent = msg;
  toast.classList.add("visible");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.remove("visible"), 4000);
}

function showProgressToast(msg, pct) {
  let pt = document.getElementById("progressToast");
  if (!pt) {
    pt = document.createElement("div");
    pt.id = "progressToast";
    pt.className = "progress-toast";
    pt.innerHTML = `<div class="progress-toast-msg"></div><div class="progress-bar-wrap"><div class="progress-bar-fill"></div></div><div class="progress-toast-pct"></div>`;
    document.body.appendChild(pt);
  }
  pt.querySelector(".progress-toast-msg").textContent  = msg;
  pt.querySelector(".progress-bar-fill").style.width   = `${pct}%`;
  pt.querySelector(".progress-toast-pct").textContent  = `${pct}%`;
  pt.classList.add("visible");
  // hide normal toast while progress is showing
  toast.classList.remove("visible");
}

function hideProgressToast() {
  const pt = document.getElementById("progressToast");
  if (pt) pt.classList.remove("visible");
}

// ── Boot ──────────────────────────────────────────────────────────────────────
// Init ALL possible cert sections at boot so event listeners are always attached.
// applyMarket() will hide/show the right ones after login.
Object.keys(Object.assign({}, MARKET_CONFIG.UAE.certificates, MARKET_CONFIG.Qatar.certificates))
  .forEach(function(t) { try { initSection(t); } catch(e) {} });
render(); // show login screen immediately while we check session

// onAuthStateChange is the single source of truth for auth state.
// It fires on every page load with the restored session (INITIAL_SESSION event),
// on sign-in (SIGNED_IN), and on sign-out (SIGNED_OUT).
sb.auth.onAuthStateChange(async (event, sbSession) => {
  if (event === "SIGNED_IN" || event === "INITIAL_SESSION") {
    if (sbSession?.user && sbSession.user.id !== session?.id) {
      // New or restored session -- load data and render
      await onSignIn(sbSession.user);
    }
  } else if (event === "SIGNED_OUT" || event === "USER_DELETED") {
    session = null; isEditor = false; isOps = false;
    state = { employees: [], settings: { ...defaultSettings } };
    render();
  }
});

// ── Group training sessions and OHC slots ───────────────────────────────
const SESSION_TYPES = { UAE: ["bfs", "ohc", "fsc", "fac", "pic"] };
const SESSION_ADMINS = ["m.illikkal@calo.app"];
const canManageSessions = () => Boolean(session && SESSION_ADMINS.includes((session.email || "").toLowerCase()));
const sessionTypes = () => SESSION_TYPES[MARKET] || [];
let sessionsCache = null, openRosterId = null;

function ensureSessionsView() {
  if (!sessionTypes().length || document.getElementById("sessions")) return;
  const after = document.querySelector('.nav-tab[data-view="requests"]') || document.querySelector('.nav-tab[data-view="dashboard"]');
  const host = document.getElementById("dashboard")?.parentElement;
  if (!after || !host) return;
  const tab = document.createElement("button");
  tab.className = "nav-tab"; tab.type = "button"; tab.dataset.view = "sessions"; tab.textContent = "🎓 Sessions & slots";
  after.insertAdjacentElement("afterend", tab);
  tab.addEventListener("click", () => { showView("sessions"); loadSessions(); });
  const times = [];
  for (let m = 7 * 60; m <= 18 * 60; m += 30) times.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
  const sec = document.createElement("section");
  sec.id = "sessions"; sec.className = "view";
  sec.innerHTML = `
    <div class="section-heading"><div><h2>Training sessions and OHC slots</h2>
      <p>Supervisors pick one of these in Slack instead of a free date, and are only asked once an open one exists. For OHC renewals they only see slots in the 14 days up to expiry.</p></div>
      <button id="sesRefresh" class="secondary-btn" type="button">Refresh</button></div>
    ${canManageSessions() ? `<section class="panel"><form id="sesForm" class="employee-quick-form">
      <label>Certificate<select name="type" required>${sessionTypes().map(t => `<option value="${t}">${escHtml(CERTIFICATES[t].label)}</option>`).join("")}</select></label>
      <label>Date<input type="date" name="date" required min="${new Date().toISOString().slice(0, 10)}"></label>
      <label>Start time<select name="time" required>${times.map(t => `<option value="${t}"${t === "09:00" ? " selected" : ""}>${fmtTime12(t)}</option>`).join("")}</select></label>
      <label>Room<input name="room" placeholder="e.g. Training Room or clinic" maxlength="60"></label>
      <label>Seats<input type="number" name="capacity" min="1" max="200" value="15" required></label>
      <button class="primary-btn" type="submit">Create session</button>
    </form></section>` : ""}
    <section class="panel"><div class="table-wrap"><table>
      <thead><tr><th>Session</th><th>Certificate</th><th>Seats</th><th>Status</th><th></th></tr></thead>
      <tbody id="sesRows"><tr><td colspan="5" class="empty-state">Loading...</td></tr></tbody>
    </table></div></section>
    <section class="panel"><div class="section-heading" style="padding:16px 18px 0"><div><h2 style="font-size:16px">Needs a session</h2>
      <p>Expired or expiring within 30 days and not booked yet. Use this to size the next session.</p></div></div>
      <div id="sesNeeds" style="padding:0 18px 16px"></div></section>`;
  host.appendChild(sec);
  sec.querySelector("#sesRefresh").addEventListener("click", loadSessions);
  sec.querySelector("#sesForm")?.addEventListener("submit", createSession);
  sec.querySelector("#sesRows").addEventListener("click", onSessionAction);
  sec.querySelector("#sesNeeds").addEventListener("click", assignToSession);
}

async function loadSessions() {
  ensureSessionsView();
  const since = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  const { data, error } = await sb.from("training_sessions")
    .select("id,cert_type,session_date,start_time,room,capacity,status,session_enrollments(id,certificate_id,employee_id,attended,enrolled_by)")
    .eq("market", MARKET).gte("session_date", since).neq("status", "cancelled")
    .order("session_date", { ascending: true }).order("start_time", { ascending: true });
  sessionsCache = error ? { error: error.message, list: [] } : { list: data || [] };
  renderSessions();
}

function renderSessions() {
  const rows = document.getElementById("sesRows"); if (!rows || !sessionsCache) return;
  const empName = id => state.employees.find(e => e.id === id) || { name: "Unknown", employeeId: "", department: "" };
  const today = new Date().toISOString().slice(0, 10);
  const admin = canManageSessions();
  if (sessionsCache.error) rows.innerHTML = `<tr><td colspan="5" class="empty-state">Could not load sessions: ${escHtml(sessionsCache.error)}</td></tr>`;
  else if (!sessionsCache.list.length) rows.innerHTML = `<tr><td colspan="5" class="empty-state">No sessions yet.</td></tr>`;
  else rows.innerHTML = sessionsCache.list.map(s => {
    const n = s.session_enrollments.length, past = s.session_date <= today;
    const status = s.status === "done" ? `<span class="badge neutral">Done</span>` : s.status === "closed" ? `<span class="badge watch">Closed</span>`
      : n >= s.capacity ? `<span class="badge warn">Full</span>` : `<span class="badge good">Open</span>`;
    const acts = !admin || s.status === "done" ? "" : [
      `<button class="secondary-btn" data-act="roster" data-id="${s.id}">${past ? "Attendance" : "Roster"}</button>`,
      past || !n ? "" : `<button class="secondary-btn" data-act="notify" data-id="${s.id}">📣 Notify supervisors</button>`,
      past ? "" : `<button class="secondary-btn" data-act="${s.status === "open" ? "close" : "open"}" data-id="${s.id}">${s.status === "open" ? "Close" : "Reopen"}</button>`,
      `<button class="secondary-btn" data-act="cancel" data-id="${s.id}">Cancel</button>`].join(" ");
    let roster = "";
    if (openRosterId === s.id || (!admin && n)) {
      const people = s.session_enrollments.map(en => { const e = empName(en.employee_id);
        return `<li>${past && admin && s.status !== "done" ? `<label><input type="checkbox" data-en="${en.id}" checked> ` : ""}<strong>${escHtml(e.name)}</strong> <small class="muted">${escHtml(e.employeeId)} · ${escHtml(e.department)}${en.enrolled_by ? " · by " + escHtml(en.enrolled_by) : ""}</small>${past && admin && s.status !== "done" ? "</label>" : ""}${en.attended === false ? ' <span class="badge bad">No-show</span>' : ""}</li>`; }).join("");
      roster = `<tr><td colspan="5"><ul class="ses-roster">${people || "<li class='muted'>Nobody enrolled yet.</li>"}</ul>
        ${past && admin && s.status !== "done" && n ? `<button class="primary-btn" data-act="attend" data-id="${s.id}">Save attendance (ticked = attended)</button>` : ""}</td></tr>`;
    }
    return `<tr><td><strong>${fmtDate(s.session_date)}</strong> · ${fmtTime12(s.start_time)}${s.room ? `<br><small class="muted">${escHtml(s.room)}</small>` : ""}</td>
      <td>${escHtml(CERTIFICATES[s.cert_type]?.label || s.cert_type)}</td><td>${n}/${s.capacity}</td><td>${status}</td><td>${acts}</td></tr>${roster}`;
  }).join("");

  const booked = new Set(sessionsCache.list.flatMap(s => s.status === "done" ? [] : s.session_enrollments.map(en => en.certificate_id)));
  document.getElementById("sesNeeds").innerHTML = sessionTypes().map(t => {
    const list = state.employees.filter(e => {
      const c = e.certificates[t];
      return certApplies(e, t) && c && c.expiryDate && !c.scheduledDate && !booked.has(e._certIds[t]) && daysUntil(c.expiryDate) <= 30;
    }).sort((a, b) => a.certificates[t].expiryDate.localeCompare(b.certificates[t].expiryDate));
    if (!list.length) return "";
    const open = sessionsCache.list.filter(x => x.cert_type === t && x.status === "open" && x.session_date > today && x.session_enrollments.length < x.capacity);
    const pick = admin && open.length ? `<div class="ses-assign" data-type="${t}"><select>${open.map(x => `<option value="${x.id}">${fmtDate(x.session_date)} · ${fmtTime12(x.start_time)}${x.room ? " · " + escHtml(x.room) : ""} · ${x.capacity - x.session_enrollments.length} left</option>`).join("")}</select>
      <button class="primary-btn" type="button" data-assign="${t}">Add ticked to session</button></div>`
      : admin ? `<p class="muted">Create a ${escHtml(CERTIFICATES[t].label)} session above to assign these people.</p>` : "";
    return `<p style="margin-top:12px"><strong>${escHtml(CERTIFICATES[t].label)}</strong> · ${list.length}</p>${pick}<ul class="ses-roster">${list.map(e => {
      const d = daysUntil(e.certificates[t].expiryDate);
      return `<li>${admin && open.length ? `<label><input type="checkbox" data-assign-emp="${e.id}" data-type="${t}"> ` : ""}<strong>${escHtml(e.name)}</strong> <small class="muted">${escHtml(e.employeeId)} · ${escHtml(e.department)}</small> <span class="badge ${d < 0 ? "bad" : "warn"}">${d < 0 ? "Expired" : "Expires"} ${fmtDate(e.certificates[t].expiryDate)}</span>${admin && open.length ? "</label>" : ""}</li>`; }).join("")}</ul>`;
  }).join("") || `<p class="muted" style="margin-top:12px">Nobody needs a session right now.</p>`;
}

async function createSession(ev) {
  ev.preventDefault();
  const f = ev.target.elements;
  const { error } = await sb.from("training_sessions").insert({
    market: MARKET, cert_type: f.type.value, session_date: f.date.value, start_time: f.time.value,
    room: f.room.value.trim(), capacity: Number(f.capacity.value), created_by: session.email,
  });
  if (error) { showToast(`Could not create session: ${error.message}`); return; }
  showToast(`${CERTIFICATES[f.type.value].label} session created for ${fmtDate(f.date.value)}.`);
  ev.target.reset(); f.time.value = "09:00"; f.capacity.value = 15;
  loadSessions();
}

async function releaseEnrollment(en, why) {
  await sb.from("certificates").update({ scheduled_date: null, scheduled_time: null, schedule_note: why, updated_at: new Date().toISOString() }).eq("id", en.certificate_id);
  await sb.from("schedule_requests").delete().eq("certificate_id", en.certificate_id).eq("status", "booked");
}

async function onSessionAction(ev) {
  const b = ev.target.closest("[data-act]"); if (!b) return;
  const s = sessionsCache.list.find(x => x.id === b.dataset.id); if (!s) return;
  const act = b.dataset.act;
  try {
    if (act === "roster") { openRosterId = openRosterId === s.id ? null : s.id; renderSessions(); return; }
    if (act === "notify") {
      if (!confirm(`Post the ${s.session_enrollments.length} attendees of the ${fmtDate(s.session_date)} session in the Slack group thread, tagging their supervisors?`)) return;
      b.disabled = true;
      const { data } = await sb.auth.getSession();
      const r = await fetch("/api/session-notify", { method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${data?.session?.access_token}` },
        body: JSON.stringify({ sessionId: s.id }) });
      const j = await r.json().catch(() => ({}));
      b.disabled = false;
      showToast(r.ok ? `📣 Supervisors notified: ${j.status}.` : `Slack post failed: ${j.error || r.status}`);
      return;
    }
    if (act === "close" || act === "open") {
      const { error } = await sb.from("training_sessions").update({ status: act === "close" ? "closed" : "open" }).eq("id", s.id); if (error) throw error;
    }
    if (act === "cancel") {
      if (!confirm(`Cancel the ${fmtDate(s.session_date)} session? ${s.session_enrollments.length} people go back to "needs a session" and supervisors are asked again.`)) return;
      for (const en of s.session_enrollments) await releaseEnrollment(en, "Session cancelled");
      const { error } = await sb.from("training_sessions").update({ status: "cancelled" }).eq("id", s.id); if (error) throw error;
      await sb.from("session_enrollments").delete().eq("session_id", s.id);
    }
    if (act === "attend") {
      const ticked = new Set([...document.querySelectorAll("#sesRows input[data-en]:checked")].map(x => x.dataset.en));
      const years = CERTIFICATES[s.cert_type].validYears;
      for (const en of s.session_enrollments) {
        const came = ticked.has(en.id);
        if (!came) await releaseEnrollment(en, `No-show ${s.session_date}`);
        // OHC attendance leaves the booking in place: saving the new card sets the real expiry
        else if (s.cert_type !== "ohc") {
          const { error } = await sb.from("certificates").update({ issue_date: s.session_date, expiry_date: calcExpiry(s.session_date, years),
            scheduled_date: null, scheduled_time: null, schedule_note: null, updated_at: new Date().toISOString() }).eq("id", en.certificate_id);
          if (error) throw error;
        }
        await sb.from("session_enrollments").update({ attended: came }).eq("id", en.id);
      }
      const { error } = await sb.from("training_sessions").update({ status: "done" }).eq("id", s.id); if (error) throw error;
      showToast(`Attendance saved: ${ticked.size} attended, ${s.session_enrollments.length - ticked.size} no-show.${s.cert_type === "ohc" ? " Save each new card to update expiry." : ""}`);
      openRosterId = null;
    }
    await loadFromSupabase(); renderAll(); loadSessions();
  } catch (err) { showToast(`Failed: ${err.message}`); }
}

async function assignToSession(ev) {
  const b = ev.target.closest("[data-assign]"); if (!b) return;
  const t = b.dataset.assign;
  const s = sessionsCache.list.find(x => x.id === b.parentElement.querySelector("select").value); if (!s) return;
  const ids = [...document.querySelectorAll(`#sesNeeds input[data-assign-emp][data-type="${t}"]:checked`)].map(x => x.dataset.assignEmp);
  if (!ids.length) { showToast("Tick the people to add first."); return; }
  const left = s.capacity - s.session_enrollments.length;
  if (ids.length > left) { showToast(`Only ${left} seat${left === 1 ? "" : "s"} left in that session.`); return; }
  b.disabled = true;
  try {
    for (const id of ids) {
      const emp = state.employees.find(e => e.id === id); const certId = emp._certIds[t];
      const { error } = await sb.from("session_enrollments").insert({ session_id: s.id, certificate_id: certId, employee_id: id, enrolled_by: session.email, enrolled_via: "portal" });
      if (error) throw error;
      const { error: e2 } = await sb.from("certificates").update({ scheduled_date: s.session_date, scheduled_time: s.start_time,
        schedule_note: `Session ${fmtDate(s.session_date)} ${fmtTime12(s.start_time)}${s.room ? " · " + s.room : ""} · assigned by ${session.email}`, updated_at: new Date().toISOString() }).eq("id", certId);
      if (e2) throw e2;
    }
    showToast(`${ids.length} added to the ${fmtDate(s.session_date)} session.`);
    await loadFromSupabase(); renderAll(); loadSessions();
  } catch (err) { showToast(`Failed: ${err.message}`); b.disabled = false; }
}
