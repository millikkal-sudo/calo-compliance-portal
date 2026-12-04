// Called by the portal's "Notify supervisors" button on a session.
// Posts the session's attendees in the group thread, tagging each department's supervisors to inform their people.
const { db, managersFor, postToThread, sessionLabel, CERT_LABELS } = require("./_lib");
const SUPABASE_URL = "https://iflquskysqchhbywvmow.supabase.co";
const SESSION_ADMINS = (process.env.SESSION_ADMINS || "m.illikkal@calo.app").split(",").map(s => s.trim().toLowerCase());

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).send("Method not allowed");
  try {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token) return res.status(401).json({ error: "Not signed in" });
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const who = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: key, Authorization: `Bearer ${token}` } });
    if (!who.ok) return res.status(401).json({ error: "Login not valid" });
    const user = await who.json();
    if (!SESSION_ADMINS.includes((user.email || "").toLowerCase())) return res.status(403).json({ error: "Only the session owner can notify" });

    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    if (!body.sessionId) return res.status(400).json({ error: "sessionId missing" });
    const [s] = await db(`training_sessions?id=eq.${encodeURIComponent(body.sessionId)}&select=id,market,cert_type,session_date,start_time,room,status,session_enrollments(employees(name,employee_id,department))`);
    if (!s) return res.status(404).json({ error: "Session not found" });
    if (s.status === "cancelled") return res.status(409).json({ error: "Session is cancelled" });
    const people = (s.session_enrollments || []).map(x => x.employees).filter(Boolean);
    if (!people.length) return res.status(409).json({ error: "Nobody in this session yet" });

    const byDept = {};
    people.forEach(p => (byDept[p.department] = byDept[p.department] || []).push(p));
    const lines = [];
    for (const [dept, list] of Object.entries(byDept)) {
      const t = await managersFor(s.market, dept, false);
      const sup = t[1].length ? t[1] : t[2];
      lines.push(`*${dept}* ${sup.map(id => `<@${id}>`).join(" ") || "_(no supervisor set)_"}\n${list.map(p => `• ${p.name} (${p.employee_id})`).join("\n")}`);
    }
    await postToThread(s.market,
      `📣 *${CERT_LABELS[s.cert_type] || s.cert_type.toUpperCase()} session* · *${sessionLabel(s)}*\nPlease inform your team members below and release them on time:\n\n${lines.join("\n\n")}`,
      s.cert_type, { tag: false });
    res.status(200).json({ status: `posted for ${people.length} people in ${Object.keys(byDept).length} department(s)` });
  } catch (err) {
    console.error("session-notify:", err);
    res.status(500).json({ error: String(err.message || err) });
  }
};
