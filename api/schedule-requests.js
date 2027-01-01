// Daily at 09:00 Gulf time (Vercel cron).
// Chain per cert, starting 14 days before expiry when no renewal is booked:
//   tier 1 managers (two people) get a DM  -> 48h, no answer ->
//   tier 2 manager (backup) gets a DM      -> 48h, no answer ->
//   HR gets it in the monthly thread.
// Everyone who has the DM can still answer until someone does; first answer wins.
// Test in a browser: /api/schedule-requests?key=CRON_SECRET&dry=1  -> lists what would happen, sends nothing
const { isSessionType, openSessions, sessionLabel, sessionBlocks, slotsFor, sendCc, timeSelect, db, slack, postToThread, closeDms, startNewOhcRequest, today, addDays, daysBetween, fmt, fmtDay, CERT_LABELS } = require("./_lib");
const SMALL_GROUP = 3;
const SESSION_WINDOW = 30;
const WAIT_MS = 46 * 3600e3; // "48 hours" measured between two 9am runs, with slack for timing drift

function requestBlocks({ id, emp, type, expiry, days, handover, now }) {
  const options = [1, 2, 3, 4, 5, 6, 7].map(i => {
    const d = addDays(now, i);
    return { text: { type: "plain_text", text: fmtDay(d) + (d > expiry ? "  (after expiry)" : "") }, value: d };
  });
  const when = days < 0 ? `*expired ${Math.abs(days)} day${days === -1 ? "" : "s"} ago*` : days === 0 ? "expires *today*" : `expires *${fmt(expiry)}* (in ${days} day${days === 1 ? "" : "s"})`;
  const lead = handover ? "⏰ *Passed to you* · no reply from the first managers in 48 hours\n" : "";
  return [
    { type: "section", text: { type: "mrkdwn", text:
      `${lead}*${emp.name}* (${emp.employee_id}, ${emp.department})\n${CERT_LABELS[type] || type.toUpperCase()} ${when}.\nPick a renewal date and time and HR will book it.` } },
    { type: "actions", block_id: "book", elements: [
      { type: "static_select", action_id: "book_date", placeholder: { type: "plain_text", text: "Choose a date" }, options },
      timeSelect(),
      { type: "button", action_id: "book_submit", style: "primary", text: { type: "plain_text", text: "Submit" }, value: id },
      { type: "button", action_id: "book_decline", text: { type: "plain_text", text: "Can't, needs HR" }, value: id },
    ] },
    { type: "context", elements: [{ type: "mrkdwn", text: "Calo Compliance Portal · your pick marks it Scheduled in the portal" }] },
  ];
}

async function dmAll(users, text, blocks, who, out) {
  const dms = [], failed = [];
  for (const user of users) {
    try { const m = await slack("chat.postMessage", { channel: user, text, blocks }); dms.push({ user, channel: m.channel, ts: m.ts }); }
    catch (e) { failed.push({ user, error: e.message, at: new Date().toISOString() }); out.errors.push(`${who} -> ${user}: ${e.message}`); }
  }
  dms.failed = failed; // kept for the portal's Slack requests tab
  return dms;
}

module.exports = async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const url = new URL(req.url, "http://x");
  if (!secret || (req.headers.authorization !== `Bearer ${secret}` && url.searchParams.get("key") !== secret)) return res.status(401).send("Unauthorized");
  const dry = url.searchParams.get("dry") === "1";
  const now = today();
  const out = { date: now, assignInPortal: [], needsSession: [], rosters: [], firstAsk: [], newJoinerOhc: [], passedToBackup: [], toHR: [], alreadyBookedInPortal: [], noManager: [], errors: [] };

  try {
    const allManagers = await db("dept_managers?select=market,department,slack_user_id,tier,manager_name");
    const managers = allManagers.filter(m => m.tier !== 4);
    const mgrNames = {}; managers.forEach(m => { mgrNames[m.slack_user_id] = (m.manager_name || "").replace(/\s*\(.*\)$/, ""); });
    for (const market of ["UAE", "Qatar"]) {
      const tiers = new Map(); // department -> { 1: [ids], 2: [ids] }
      for (const m of managers.filter(x => x.market === market)) {
        const k = m.department.trim().toLowerCase();
        const t = tiers.get(k) || { 1: [], 2: [], 3: [] };
        t[m.tier === 3 ? 3 : m.tier === 2 ? 2 : 1].push(m.slack_user_id); tiers.set(k, t);
      }
      if (!tiers.size) continue; // market not switched on yet
      // "*" rows (e.g. HSE) are added to every department's list
      const everyone = tiers.get("*") || { 1: [], 2: [], 3: [] };
      const tierOf = dept => {
        const t = tiers.get((dept || "").trim().toLowerCase()) || { 1: [], 2: [], 3: [] };
        const merge = (a, b) => [...new Set([...a, ...(b || [])])];
        const first = merge(t[1], everyone[1]);
        const backup = merge(t[2], everyone[2]).filter(id => !first.includes(id));
        const cc = merge(t[3], everyone[3]).filter(id => !first.includes(id) && !backup.includes(id));
        return { 1: first, 2: backup, 3: cc };
      };

      const escalationManagers = dept => {
        const d = (dept || "").trim().toLowerCase();
        return [...new Set(allManagers.filter(m => m.market === market && (m.tier === 3 || m.tier === 4) && [d, "*"].includes(m.department.trim().toLowerCase())).map(m => m.slack_user_id))];
      };

      // ── 1. Move along open requests that waited 48h ───────────────────────────
      const cutoff = new Date(Date.now() - WAIT_MS).toISOString();
      const open = await db(`schedule_requests?select=id,level,stage,note,expiry_date,dm_messages,dm_failed,certificate_id,certificates(type,issue_date,scheduled_date,employees(name,employee_id,department))&market=eq.${market}&status=eq.sent&level_at=lt.${cutoff}`);
      for (const r of open) {
        const c = r.certificates || {}; const e = c.employees || {}; const label = CERT_LABELS[c.type] || (c.type || "").toUpperCase();
        if (r.note === "test") continue; // test requests never move on to backup or HR
        const isNew = r.stage === "new";
        const who = isNew ? `${e.name} · new joiner OHC` : `${e.name} · ${(c.type || "").toUpperCase()} · expires ${fmt(r.expiry_date)}`;
        try {
          if (isNew && c.issue_date) { // OHC card already entered in the portal
            if (dry) { out.alreadyBookedInPortal.push(who); continue; }
            await db(`schedule_requests?id=eq.${r.id}`, { method: "PATCH", body: { status: "booked", note: "OHC recorded in portal", responded_at: new Date().toISOString() } });
            await closeDms(r.dm_messages, null, `OHC already recorded for *${e.name}*. Nothing to do.`);
            out.alreadyBookedInPortal.push(who); continue;
          }
          if (c.scheduled_date) { // HR booked it straight in the portal meanwhile
            if (dry) { out.alreadyBookedInPortal.push(who); continue; }
            await db(`schedule_requests?id=eq.${r.id}`, { method: "PATCH", body: { status: "booked", booked_date: c.scheduled_date, note: "booked in portal", responded_at: new Date().toISOString() } });
            await closeDms(r.dm_messages, null, `Already booked in the portal: *${e.name}* · ${label} on ${fmt(c.scheduled_date)}. Nothing to do.`);
            out.alreadyBookedInPortal.push(who); continue;
          }
          const backup = tierOf(e.department)[2];
          const sessions = isSessionType(market, c.type) ? slotsFor(await openSessions(market, c.type), c.type, r.expiry_date) : null;
          if (r.level === 1 && backup.length && !(sessions && !sessions.length)) {
            if (dry) { out.passedToBackup.push(`${who} -> ${backup.length} backup`); continue; }
            const blocks = sessions
              ? sessionBlocks({ id: r.id, emp: e, type: c.type, expiry: r.expiry_date, days: r.expiry_date && daysBetween(now, r.expiry_date), handover: true, sessions })
              : requestBlocks({ id: r.id, emp: e, type: c.type, expiry: r.expiry_date, days: daysBetween(now, r.expiry_date), handover: true, now });
            const dms = await dmAll(backup, isNew ? `New joiner needs an OHC (passed to you): ${e.name}` : `Renewal date needed (passed to you): ${e.name} · ${(c.type || "").toUpperCase()}`, blocks, who, out);
            if (dms.length) {
              await db(`schedule_requests?id=eq.${r.id}`, { method: "PATCH", body: { level: 2, level_at: new Date().toISOString(), dm_messages: [...(r.dm_messages || []), ...dms], dm_failed: [...(r.dm_failed || []), ...dms.failed] } });
              out.passedToBackup.push(who); continue;
            }
          }
          if (dry) { out.toHR.push(who); continue; }
          if (!isNew && r.level < 3 && isSessionType(market, c.type)) {
            const asked = [...new Set((r.dm_messages || []).filter(d => !d.cc).map(d => d.user))];
            const bosses = escalationManagers(e.department).filter(id => !asked.includes(id));
            const noun = c.type === "ohc" ? "slot" : "session";
            await postToThread(market, `⏰ *No ${noun} picked in 48h:* *${e.name}* (${e.employee_id}, ${e.department}) · ${label} · expires ${fmt(r.expiry_date)}\n${asked.map(id => `<@${id}>`).join(" ")} please pick a ${noun} from your DM.${bosses.length ? `\ncc ${bosses.map(id => `<@${id}>`).join(" ")}` : ""}`, c.type, { tag: false });
            await db(`schedule_requests?id=eq.${r.id}`, { method: "PATCH", body: { level: 3, level_at: new Date().toISOString() } });
            out.toHR.push(`${who} (tagged supervisors in thread)`); continue;
          }
          await postToThread(market, isNew
            ? `⏰ *No reply from managers in time:* new joiner *${e.name}* (${e.employee_id}, ${e.department}) needs an OHC appointment. Please arrange directly.`
            : `⏰ *No reply from managers in time:* *${e.name}* (${e.employee_id}, ${e.department}) · ${label} · expires ${fmt(r.expiry_date)}. Please book directly.`, c.type);
          await db(`schedule_requests?id=eq.${r.id}`, { method: "PATCH", body: { status: "escalated", responded_at: new Date().toISOString() } });
          await closeDms(r.dm_messages, null, `No reply in time, so HR now has this one: *${e.name}* · ${label}.`);
          out.toHR.push(who);
        } catch (err) { out.errors.push(`${who}: ${err.message}`); }
      }

      // ── 2. Start the chain for certs that just entered the 14-day window ──────
      const emps = await db(`employees?select=id,name,employee_id,department&market=eq.${market}&limit=10000`);
      const empById = new Map(emps.map(e => [e.id, e]));
      const certs = await db(`certificates?select=id,employee_id,type,expiry_date&market=eq.${market}&scheduled_date=is.null&expiry_date=gte.${now}&expiry_date=lte.${addDays(now, SESSION_WINDOW)}&limit=10000`)
        .then(rows => rows.filter(c => isSessionType(market, c.type) || c.expiry_date <= addDays(now, 14)));
      const existing = certs.length
        ? await db(`schedule_requests?select=certificate_id,expiry_date&certificate_id=in.(${certs.map(c => c.id).join(",")})`)
        : [];
      const sessionCache = {};
      const needs = {}, small = {};
      const groupSize = {};
      for (const c of certs) {
        const emp = empById.get(c.employee_id); if (!emp) continue;
        const k = `${c.type}|${(emp.department || "").trim().toLowerCase()}`;
        groupSize[k] = (groupSize[k] || 0) + 1;
      }
      for (const c of certs) {
        if (existing.some(r => r.certificate_id === c.id && r.expiry_date === c.expiry_date)) continue; // chain already running or finished
        const emp = empById.get(c.employee_id); if (!emp) continue;
        if (String(emp.employee_id || "").startsWith("TEST-")) continue; // test data is never sent to real supervisors
        const who = `${emp.name} · ${c.type.toUpperCase()} · expires ${fmt(c.expiry_date)}`;
        const t = tierOf(emp.department);
        const first = t[1].length ? t[1] : t[2];
        const level = t[1].length ? 1 : 2;
        let sessions = null;
        if (c.type !== "ohc" && isSessionType(market, c.type) && groupSize[`${c.type}|${(emp.department || "").trim().toLowerCase()}`] <= SMALL_GROUP) {
          (small[c.type] = small[c.type] || []).push(emp); out.assignInPortal.push(who); continue;
        }
        if (first.length && isSessionType(market, c.type)) {
          sessionCache[c.type] = sessionCache[c.type] || await openSessions(market, c.type);
          sessions = slotsFor(sessionCache[c.type], c.type, c.expiry_date);
          if (!sessions.length) { (needs[c.type] = needs[c.type] || []).push({ ...emp, expiry: c.expiry_date }); out.needsSession.push(who); continue; }
        }
        if (dry) { (first.length ? out.firstAsk : out.noManager).push(`${who} -> ${first.length ? first.length + " manager(s)" : emp.department}`); continue; }
        try {
          if (!first.length) {
            await db("schedule_requests", { method: "POST", body: { certificate_id: c.id, market, stage: "14", expiry_date: c.expiry_date, status: "escalated", note: "no manager mapped" } });
            await postToThread(market, `⚠️ *No manager set for ${emp.department}*, please book directly: *${emp.name}* (${emp.employee_id}) · ${CERT_LABELS[c.type] || c.type} · expires ${fmt(c.expiry_date)}`, c.type);
            out.noManager.push(who); continue;
          }
          const [row] = await db("schedule_requests", { method: "POST", prefer: "return=representation",
            body: { certificate_id: c.id, market, stage: "14", expiry_date: c.expiry_date, status: "sent", level } });
          const blocks = sessions
            ? sessionBlocks({ id: row.id, emp, type: c.type, expiry: c.expiry_date, days: daysBetween(now, c.expiry_date), handover: false, sessions })
            : requestBlocks({ id: row.id, emp, type: c.type, expiry: c.expiry_date, days: daysBetween(now, c.expiry_date), handover: false, now });
          const dms = await dmAll(first, `Renewal date needed: ${emp.name} · ${c.type.toUpperCase()} expires ${fmt(c.expiry_date)}`, blocks, who, out);
          const cc = await sendCc(t[3], { emp, what: `${CERT_LABELS[c.type] || c.type.toUpperCase()} renewal · expires ${fmt(c.expiry_date)}`, bookers: first, names: mgrNames });
          cc.errors.forEach(x => out.errors.push(`${who} -> CC ${x.user}: ${x.error}`));
          await db(`schedule_requests?id=eq.${row.id}`, { method: "PATCH", body: { dm_messages: [...dms, ...cc.dms], dm_failed: [...dms.failed, ...cc.errors], slack_channel: dms[0] && dms[0].channel, slack_ts: dms[0] && dms[0].ts } });
          if (!dms.length) throw new Error("no manager could be messaged");
          out.firstAsk.push(who);
        } catch (e) { out.errors.push(`${who}: ${e.message}`); }
      }

      if (!dry) for (const [type, list] of Object.entries(small)) {
        try {
          await postToThread(market, `🎓 *${CERT_LABELS[type] || type.toUpperCase()}: assign in the portal* · ${list.length} due in the next ${SESSION_WINDOW} days from departments with ${SMALL_GROUP} or fewer, so supervisors aren't asked:\n${list.map(e => `• ${e.name} (${e.employee_id}, ${e.department})`).join("\n")}`, type);
        } catch (err) { out.errors.push(`assign ${type}: ${err.message}`); }
      }
      if (!dry) for (const [type, list] of Object.entries(needs)) {
        try {
          const noun = type === "ohc" ? "slot" : "session";
          await postToThread(market, `📅 *No open ${CERT_LABELS[type] || type.toUpperCase()} ${noun}* for ${list.length} ${list.length === 1 ? "person" : "people"} due in the next ${SESSION_WINDOW} days. Create a ${noun} in the portal and supervisors get asked tomorrow:\n${list.map(e => `• ${e.name} (${e.employee_id}, ${e.department})${type === "ohc" ? ` · expires ${fmt(e.expiry)}` : ""}`).join("\n")}`, type);
        } catch (err) { out.errors.push(`needs session ${type}: ${err.message}`); }
      }

      // ── 3b. Day-before roster for each session ──
      try {
        const tomorrow = addDays(now, 1);
        const due = await db(`training_sessions?market=eq.${market}&session_date=eq.${tomorrow}&status=in.(open,closed)&roster_posted_at=is.null&select=id,cert_type,session_date,start_time,room,capacity,session_enrollments(employees(name,employee_id,department))`);
        for (const s of due) {
          const people = (s.session_enrollments || []).map(x => x.employees).filter(Boolean);
          if (dry) { out.rosters.push(`${s.cert_type} ${sessionLabel(s)}: ${people.length}`); continue; }
          const trainers = await db(`session_trainers?market=eq.${market}&cert_types=cs.{${s.cert_type}}&select=slack_user_id`).catch(() => []);
          const tTags = trainers.map(t => `<@${t.slack_user_id}>`).join(" ");
          await postToThread(market, `${tTags ? tTags + " " : ""}🗒️ *Tomorrow: ${CERT_LABELS[s.cert_type] || s.cert_type.toUpperCase()}* · ${sessionLabel(s)} · ${people.length}/${s.capacity}\n${people.length ? people.map(p => `• ${p.name} (${p.employee_id}, ${p.department})`).join("\n") : "_Nobody enrolled yet._"}`, s.cert_type);
          await db(`training_sessions?id=eq.${s.id}`, { method: "PATCH", body: { roster_posted_at: new Date().toISOString() } });
          out.rosters.push(`${s.cert_type} ${sessionLabel(s)}: ${people.length}`);
        }
      } catch (err) { out.errors.push(`roster: ${err.message}`); }

      // ── 3. Safety net: Emirates ID confirmed in the last 30 days but no OHC request went out ──
      if (market === "UAE") {
        try {
          const since = new Date(Date.now() - 30 * 864e5).toISOString();
          const joiners = await db(`employees?select=id,name,employee_id,department,eid_confirmed_by&market=eq.${market}&eid_confirmed=eq.true&eid_confirmed_at=gte.${since}`);
          const manual = joiners.filter(j => !String(j.eid_confirmed_by || "").startsWith("auto"));
          if (manual.length) {
            const ohc = await db(`certificates?select=id,employee_id,issue_date,scheduled_date&type=eq.ohc&employee_id=in.(${manual.map(j => j.id).join(",")})`);
            const asked = ohc.length ? await db(`schedule_requests?select=certificate_id&stage=eq.new&certificate_id=in.(${ohc.map(c => c.id).join(",")})`) : [];
            for (const c of ohc) {
              if (c.issue_date || c.scheduled_date || asked.some(a => a.certificate_id === c.id)) continue;
              const j = manual.find(x => x.id === c.employee_id);
              if (dry) { out.newJoinerOhc.push(`${j.name} (retry)`); continue; }
              try { out.newJoinerOhc.push(`${j.name}: ${await startNewOhcRequest({ market, emp: j, certId: c.id })}`); }
              catch (err) { out.errors.push(`${j.name} new OHC: ${err.message}`); }
            }
          }
        } catch (err) { out.errors.push(`new joiner check: ${err.message}`); }
      }
    }
    res.status(200).json(out);
  } catch (err) {
    res.status(500).json({ error: String(err.message || err), ...out });
  }
};
module.exports.requestBlocks = requestBlocks;
