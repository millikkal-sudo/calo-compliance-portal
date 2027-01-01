// Slack Interactivity endpoint: handles the Submit / "Can't, needs HR" buttons in the manager DMs.
// Slack app > Interactivity & Shortcuts > Request URL: https://calo-compliance-portal.vercel.app/api/slack-interact
const crypto = require("crypto");
const { sessionLabel, today, addDays, fmtTime, db, postToThread, closeDms, fmt, fmtDay, CERT_LABELS } = require("./_lib");
// Slack needs an answer within 3 seconds, so we reply at once and finish the booking in the background
let waitUntil = null;
try { ({ waitUntil } = require("@vercel/functions")); } catch (e) { /* fall back to doing the work before replying */ }

async function readRaw(req) {
  if (req.rawBody) return req.rawBody.toString("utf8");
  const chunks = []; for await (const c of req) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString("utf8");
}
function verified(req, raw) {
  const ts = req.headers["x-slack-request-timestamp"], sig = req.headers["x-slack-signature"] || "";
  if (!ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const mine = "v0=" + crypto.createHmac("sha256", process.env.SLACK_SIGNING_SECRET || "").update(`v0:${ts}:${raw}`).digest("hex");
  return sig.length === mine.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(mine));
}
const reply = (url, body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const done = text => ({ replace_original: true, text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] });

module.exports = async (req, res) => {
  const raw = await readRaw(req);
  if (!verified(req, raw)) { console.error("slack-interact: bad or missing signature (check SLACK_SIGNING_SECRET)"); return res.status(401).send("Invalid signature"); }
  const p = JSON.parse(new URLSearchParams(raw).get("payload") || "{}");
  const action = p.type === "block_actions" && p.actions && p.actions[0];
  if (!action || action.action_id === "book_date" || action.action_id === "book_time" || action.action_id === "book_session") return res.status(200).end(); // picking from the list needs no reply

  const work = handle(p, action).catch(err => console.error("slack-interact:", err));
  if (waitUntil) { waitUntil(work); return res.status(200).end(); }
  await work; return res.status(200).end();
};

async function handle(p, action) {
  try {
    const [r] = await db(`schedule_requests?id=eq.${encodeURIComponent(action.value)}&select=id,status,stage,note,market,expiry_date,certificate_id,certificates(type,employees(name,employee_id,department))`);
    if (!r) { await reply(p.response_url, done("This request no longer exists.")); return; }
    const e = r.certificates?.employees || {}; const type = r.certificates?.type || "";
    const label = CERT_LABELS[type] || type.toUpperCase();
    if (r.status !== "sent") { await reply(p.response_url, done(`Already handled (${r.status}): *${e.name}* · ${label}.`)); return; }
    const nowIso = new Date().toISOString();
    const picker = p.user?.name || p.user?.username || "a manager"; // shown as plain text so the manager isn't pinged
    const isTest = r.note === "test"; // test mode: never post to the group
    const isNew = r.stage === "new"; // new joiner OHC appointment (no expiry yet)
    const sameCycle = isNew
      ? `schedule_requests?id=eq.${r.id}&status=eq.sent`
      : `schedule_requests?certificate_id=eq.${r.certificate_id}&expiry_date=eq.${r.expiry_date}&status=eq.sent`;

    const sessionId = p.state?.values?.book?.book_session?.selected_option?.value;
    const isSessionDm = p.state?.values?.book && "book_session" in p.state.values.book;
    const noun = type === "ohc" ? "slot" : "session";
    if (action.action_id === "book_submit" && isSessionDm) {
      if (!sessionId) { await reply(p.response_url, { response_type: "ephemeral", replace_original: false, text: `Pick a ${noun} first, then tap Submit.` }); return; }
      const [s] = await db(`training_sessions?id=eq.${encodeURIComponent(sessionId)}&select=id,status,capacity,session_date,start_time,room,session_enrollments(id)`);
      if (s && s.session_date <= today()) {
        await reply(p.response_url, { response_type: "ephemeral", replace_original: false, text: `That ${noun} is today or already passed. Pick a later one, or tap No ${noun} fits.` }); return;
      }
      if (!s || s.status !== "open" || (s.session_enrollments || []).length >= s.capacity) {
        await reply(p.response_url, { response_type: "ephemeral", replace_original: false, text: `That ${noun} is full or closed now. Pick another one.` }); return;
      }
      const claimed = await db(sameCycle, { method: "PATCH", prefer: "return=representation",
        body: { status: "booked", booked_date: s.session_date, booked_time: s.start_time, responded_by: p.user?.id, responded_at: nowIso } });
      if (!claimed.length) { await reply(p.response_url, done(`Already handled by someone else: *${e.name}* · ${label}.`)); return; }
      const [cert] = await db(`certificates?id=eq.${r.certificate_id}&select=employee_id`);
      const upcoming = await db(`session_enrollments?certificate_id=eq.${r.certificate_id}&select=id,training_sessions!inner(session_date)&training_sessions.session_date=gte.${today()}`);
      if (upcoming.length) await db(`session_enrollments?id=in.(${upcoming.map(x => x.id).join(",")})`, { method: "DELETE" });
      // anvil: seat count checked before insert, not locked; two last-seat picks at once can overfill by one
      await db("session_enrollments", { method: "POST", body: { session_id: s.id, certificate_id: r.certificate_id, employee_id: cert.employee_id, request_id: r.id, enrolled_by: picker, enrolled_via: "slack" } });
      await db(`certificates?id=eq.${r.certificate_id}`, { method: "PATCH", body: {
        scheduled_date: s.session_date, scheduled_time: s.start_time, schedule_note: `Session ${sessionLabel(s)} · via Slack by ${picker}`, updated_at: nowIso } });
      const slotPost = isNew
        ? `🆕 *New joiner OHC: please prepare the application form and book* · *${e.name}* (${e.employee_id}, ${e.department}) · slot *${sessionLabel(s)}* · scheduled by ${picker}`
        : type === "ohc"
          ? `✅ *Please book:* *${e.name}* (${e.employee_id}, ${e.department}) · ${label} · slot *${sessionLabel(s)}* · expires ${fmt(r.expiry_date)} · scheduled by ${picker}`
          : `🎓 *${e.name}* (${e.employee_id}, ${e.department}) · ${label} · session *${sessionLabel(s)}* · scheduled by ${picker}`;
      if (!isTest) await postToThread(r.market, slotPost, type, { tag: type === "ohc" });
      await reply(p.response_url, done(`✅ *Seat reserved:* *${e.name}* · ${label} · *${sessionLabel(s)}*.${isTest ? "\n🧪 Test: nothing was posted to the group." : ""}`));
      await closeDms(claimed.map(x => x.dm_messages), p.message?.ts, `✅ Scheduled by ${picker}: *${e.name}* · ${label} · ${sessionLabel(s)}. Nothing to do.`);
    } else if (action.action_id === "book_nosession") {
      const claimed = await db(sameCycle, { method: "PATCH", prefer: "return=representation",
        body: { status: "no_session", responded_by: p.user?.id, responded_at: nowIso } });
      if (!claimed.length) { await reply(p.response_url, done(`Already handled by someone else: *${e.name}* · ${label}.`)); return; }
      if (!isTest) await postToThread(r.market, `📅 *No ${noun} fits:* *${e.name}* (${e.employee_id}, ${e.department}) · ${label} · ${isNew ? "new joiner" : `expires ${fmt(r.expiry_date)}`} · said by ${picker}. Please add a ${noun} or book directly.`, type);
      await reply(p.response_url, done(`Noted: *${e.name}* · ${label}. ${type === "ohc" ? "HR will add a slot or book directly." : "The training team will add a session."}`));
      await closeDms(claimed.map(x => x.dm_messages), p.message?.ts, `${picker} said no ${noun} fits: *${e.name}* · ${label}. Nothing to do.`);
    } else if (action.action_id === "book_submit") {
      const date = p.state?.values?.book?.book_date?.selected_option?.value;
      const time = p.state?.values?.book?.book_time?.selected_option?.value;
      if (!date || !time) {
        await reply(p.response_url, { response_type: "ephemeral", replace_original: false, text: `Pick ${!date && !time ? "a date and a time" : !date ? "a date" : "a time"} first, then tap Submit.` });
        return;
      }
      if (date <= today()) {
        await reply(p.response_url, { response_type: "ephemeral", replace_original: false, text: `Same-day booking isn't possible. Pick ${fmtDay(addDays(today(), 1))} or later.` }); return;
      }
      // Claim it first so two managers pressing Submit at once can't both book
      const claimed = await db(sameCycle, { method: "PATCH", prefer: "return=representation",
        body: { status: "booked", booked_date: date, booked_time: time, responded_by: p.user?.id, responded_at: nowIso } });
      if (!claimed.length) { await reply(p.response_url, done(`Already handled by someone else: *${e.name}* · ${label}.`)); return; }
      await db(`certificates?id=eq.${r.certificate_id}`, { method: "PATCH", body: {
        scheduled_date: date, scheduled_time: time, schedule_note: `${isNew ? "OHC appointment set" : "Booked"} via Slack by ${p.user?.name || p.user?.username || p.user?.id}`, updated_at: nowIso } });
      if (!isTest) await postToThread(r.market, isNew
        ? `🆕 *New joiner OHC: please prepare the application form and book* · *${e.name}* (${e.employee_id}, ${e.department}) · appointment *${fmtDay(date)} ${date.slice(0, 4)}, ${fmtTime(time)}* · scheduled by ${picker}`
        : `✅ *Please book:* *${e.name}* (${e.employee_id}, ${e.department}) · ${label} · *${fmtDay(date)} ${date.slice(0, 4)}, ${fmtTime(time)}* · expires ${fmt(r.expiry_date)} · scheduled by ${picker}`, type);
      await reply(p.response_url, done(isNew
        ? `✅ *OHC appointment set:* *${e.name}* on *${fmtDay(date)}, ${fmtTime(time)}*.\nHR will prepare the application form.${isTest ? "\n🧪 Test: nothing was posted to the group." : ""}`
        : `✅ *Booked:* *${e.name}* · ${label} on *${fmtDay(date)}, ${fmtTime(time)}*.\nHR has it, and the portal now shows Scheduled.${isTest ? "\n🧪 Test: nothing was posted to the group." : ""}`));
      await closeDms(claimed.map(x => x.dm_messages), p.message?.ts, `✅ Scheduled by ${picker}: *${e.name}* · ${label} on *${fmtDay(date)}, ${fmtTime(time)}*. Nothing to do.`);
    } else if (action.action_id === "book_decline") {
      const claimed = await db(sameCycle, { method: "PATCH", prefer: "return=representation",
        body: { status: "declined", responded_by: p.user?.id, responded_at: nowIso } });
      if (!claimed.length) { await reply(p.response_url, done(`Already handled by someone else: *${e.name}* · ${label}.`)); return; }
      if (!isTest) await postToThread(r.market, isNew
        ? `❗ *New joiner OHC, manager can't schedule:* *${e.name}* (${e.employee_id}, ${e.department}) · ${picker} can't arrange this one. Please book directly.`
        : `❗ *Manager can't schedule:* *${e.name}* (${e.employee_id}, ${e.department}) · ${label} · expires ${fmt(r.expiry_date)} · ${picker} can't schedule this one.`, type);
      await reply(p.response_url, done(`Sent to HR: *${e.name}* · ${label}. They'll take it from here.`));
      await closeDms(claimed.map(x => x.dm_messages), p.message?.ts, `Sent to HR by ${picker}: *${e.name}* · ${label}. Nothing to do.`);
    }
  } catch (err) {
    console.error("slack-interact:", err);
    await reply(p.response_url, { response_type: "ephemeral", replace_original: false, text: `Something went wrong, HR has not been notified: ${err.message}` }).catch(() => {});
  }
}
