/* Lead Desk workflow rules: QUANTUM Operations design v1 (QUANTUM note #4).
   Pure functions, no browser APIs, so the same rules run in the app and in the tests.
   Times are milliseconds since the epoch. Arizona does not observe daylight saving: local time is UTC-7. */
(function (root) {
  "use strict";

  const HOUR = 3600e3, DAY = 24 * HOUR;
  const AZ_OFFSET = -7 * HOUR;

  const STATUSES = ["NEW", "REPLIED", "QUALIFYING", "BOOKED", "QUOTE SENT", "WON", "COMPLETED", "LOST",
    "NO RESPONSE", "OUT OF AREA", "DO NOT CONTACT"];
  const CLOSED = new Set(["LOST", "NO RESPONSE", "OUT OF AREA", "DO NOT CONTACT"]);
  const TYPES = ["Emergency repair", "Replacement or install quote", "Maintenance booking", "Other"];
  const SOURCES = ["Phone", "Web form", "Email", "Text", "Directory", "Referral", "Other"];
  const REQUIRED = { name: "Name", contact: "Best contact (phone or email)", source: "Source", type: "Enquiry type",
    problem: "Problem summary" };
  const IMPORTANT = { address: "Address or ZIP", system: "System type", urgency: "Urgency", window: "Preferred time" };
  // Moves from the design: NEW->REPLIED->QUALIFYING/BOOKED->QUOTE SENT->WON/LOST/NO RESPONSE; WON->COMPLETED.
  const MOVES = {
    "NEW": ["REPLIED", "OUT OF AREA"],
    "REPLIED": ["QUALIFYING", "BOOKED", "QUOTE SENT", "NO RESPONSE", "LOST", "OUT OF AREA"],
    "QUALIFYING": ["BOOKED", "QUOTE SENT", "NO RESPONSE", "LOST", "OUT OF AREA"],
    "BOOKED": ["QUOTE SENT", "WON", "COMPLETED", "LOST"],
    "QUOTE SENT": ["WON", "LOST", "NO RESPONSE"],
    "WON": ["COMPLETED"],
    "COMPLETED": [], "LOST": [], "NO RESPONSE": ["REPLIED"], "OUT OF AREA": [], "DO NOT CONTACT": [],
  };
  const NEEDS_REASON = new Set(["LOST", "NO RESPONSE", "OUT OF AREA"]);
  const MAX_UNSOLICITED = 3;   // nudges and quote check-ins, per lead
  const QUIET_START = 20, QUIET_END = 8;   // no unsolicited messages from 20:00 to 08:00 Arizona time

  class WorkflowError extends Error {}

  const azHour = (t) => new Date(t + AZ_OFFSET).getUTCHours();
  const azDay = (t) => new Date(t + AZ_OFFSET).getUTCDay();   // 0 Sunday … 6 Saturday
  const quietHours = (t) => { const h = azHour(t); return h >= QUIET_START || h < QUIET_END; };

  function addBusinessDay(t) {
    let d = t + DAY;
    while (azDay(d) === 0 || azDay(d) === 6) d += DAY;
    return d;
  }

  function missing(f) {
    return Object.keys(REQUIRED).filter((k) => !String(f[k] ?? "").trim()).map((k) => REQUIRED[k]);
  }

  function inServiceArea(lead, settings) {
    const zips = (settings.zips || []).map(String);
    if (!zips.length) return null;                    // no service area set: unknown, not a fit decision
    const z = String(lead.address || "").match(/\b(\d{5})\b/);
    if (!z) return null;                              // no ZIP given: unknown, never guessed
    return zips.includes(z[1]);
  }

  function newLead(fields, now, id) {
    const gaps = missing(fields);
    if (gaps.length) throw new WorkflowError("Can't save: missing " + gaps.join(", "));
    if (!TYPES.includes(fields.type)) throw new WorkflowError("Unknown enquiry type");
    if (!SOURCES.includes(fields.source)) throw new WorkflowError("Unknown source");
    const lead = {
      id, received: fields.received ?? now, status: "NEW", statusSince: fields.received ?? now,
      name: fields.name.trim(), contact: fields.contact.trim(), source: fields.source, type: fields.type,
      problem: fields.problem.trim(), address: (fields.address || "").trim(), property: fields.property || "",
      system: fields.system || "", urgency: fields.urgency || "", window: fields.window || "",
      consent: fields.consent || "", quote: null, bookedFor: null, reason: "", complaint: false,
      nextAction: "Send first reply", nextDue: null,
      unsolicited: 0, stageFollowups: 0, reviewAsks: 0, awaitingUs: true, history: [],
    };
    lead.history.push({ at: now, event: "Captured", detail: `${lead.source}, ${lead.type}` });
    return lead;
  }

  function setStatus(lead, to, now, opts = {}) {
    if (!STATUSES.includes(to)) throw new WorkflowError("Unknown status " + to);
    if (lead.status === "DO NOT CONTACT") throw new WorkflowError("This customer asked not to be contacted.");
    if (to !== "DO NOT CONTACT" && !MOVES[lead.status].includes(to))
      throw new WorkflowError(`Can't move from ${lead.status} to ${to}`);
    if (NEEDS_REASON.has(to) && !String(opts.reason || "").trim()) throw new WorkflowError(`${to} needs a reason`);
    if (to === "BOOKED" && !opts.bookedFor) throw new WorkflowError("BOOKED needs a visit date and time");
    if (to === "QUOTE SENT" && opts.quote != null && !(Number(opts.quote) > 0)) throw new WorkflowError("Quote amount must be positive");
    const from = lead.status;
    lead.status = to; lead.statusSince = now; lead.stageFollowups = 0;
    if (opts.reason) lead.reason = String(opts.reason).trim();
    if (opts.bookedFor) lead.bookedFor = opts.bookedFor;
    if (opts.quote != null) lead.quote = Number(opts.quote);
    lead.nextAction = opts.nextAction || defaultNext(to);
    lead.nextDue = opts.nextDue ?? null;
    if (to === "DO NOT CONTACT") lead.awaitingUs = false;
    lead.history.push({ at: now, event: `${from} → ${to}`, detail: opts.reason || opts.note || "" });
    return lead;
  }

  function defaultNext(status) {
    return {
      "REPLIED": "Wait for the customer's details", "QUALIFYING": "Collect details, then book",
      "BOOKED": "Do the visit", "QUOTE SENT": "Follow up on the quote", "WON": "Do the job, then mark completed",
      "COMPLETED": "Ask for a review", "NO RESPONSE": "None", "LOST": "None", "OUT OF AREA": "None",
      "DO NOT CONTACT": "Never contact again", "NEW": "Send first reply",
    }[status];
  }

  /* The customer wrote back: follow-ups pause until the business replies. */
  function customerReplied(lead, now, text) {
    if (/^\s*(stop|unsubscribe|opt[ -]?out|cancel|quit|end)\b/i.test(text || "")) {
      return setStatus(lead, "DO NOT CONTACT", now, { note: "Customer replied STOP" });
    }
    lead.awaitingUs = true;
    lead.history.push({ at: now, event: "Customer replied", detail: (text || "").slice(0, 200) });
    return lead;
  }

  /* An approved message went out. kind: reply (answering the customer), followup (unsolicited), review. */
  function recordSent(lead, now, kind) {
    if (lead.status === "DO NOT CONTACT") throw new WorkflowError("This customer asked not to be contacted.");
    const check = canSend(lead, now, kind);
    if (!check.ok) throw new WorkflowError(check.why);
    if (kind === "followup") { lead.unsolicited += 1; lead.stageFollowups += 1; }
    if (kind === "review") lead.reviewAsks += 1;
    if (kind === "reply") { lead.awaitingUs = false; lead.statusSince = now; lead.stageFollowups = 0; }
    lead.history.push({ at: now, event: kind === "reply" ? "Reply sent" : kind === "review" ? "Review request sent" : "Follow-up sent", detail: "" });
    if (lead.status === "NEW" && kind === "reply") setStatus(lead, "REPLIED", now);
    return lead;
  }

  /* Whether a message may go out now. Answering a customer who wrote to us is allowed at any hour;
     unsolicited follow-ups and review requests respect quiet hours and the caps. */
  function canSend(lead, now, kind) {
    if (lead.status === "DO NOT CONTACT") return { ok: false, why: "Customer asked not to be contacted." };
    if (kind === "reply") return { ok: true };
    if (quietHours(now)) return { ok: false, why: "Quiet hours (20:00–08:00 Arizona time): schedule it for the morning." };
    if (kind === "followup" && lead.unsolicited >= MAX_UNSOLICITED) return { ok: false, why: `Limit of ${MAX_UNSOLICITED} follow-ups reached.` };
    if (kind === "review" && lead.complaint) return { ok: false, why: "No review requests after a complaint." };
    if (kind === "review" && lead.reviewAsks >= 2) return { ok: false, why: "Review request and one reminder already sent." };
    return { ok: true };
  }

  function overdue(lead, now) {
    if (lead.status !== "NEW") return null;
    const deadline = lead.type === "Emergency repair" ? lead.received + 2 * HOUR : addBusinessDay(lead.received);
    return now >= deadline ? { hours: Math.floor((now - lead.received) / HOUR), deadline } : null;
  }

  /* What should happen next for each lead, as of `now`. */
  function dueActions(lead, now) {
    const out = [];
    const age = (now - lead.statusSince) / DAY;
    if (lead.status === "DO NOT CONTACT" || CLOSED.has(lead.status)) return out;
    const od = overdue(lead, now);
    if (od) out.push({ kind: "overdue", label: `First reply overdue (${od.hours} h waiting)`, template: templateFor(lead) });
    else if (lead.status === "NEW") out.push({ kind: "reply", label: "Send first reply", template: templateFor(lead) });
    if (lead.awaitingUs && lead.status !== "NEW") out.push({ kind: "reply", label: "Customer replied: answer them", template: null });
    if (lead.awaitingUs) return out;   // all follow-ups stop while the customer is waiting on us
    const capped = lead.unsolicited >= MAX_UNSOLICITED;
    if (lead.status === "REPLIED" || lead.status === "QUALIFYING") {
      const steps = [2, 5];
      if (age >= 10) out.push({ kind: "close", label: "No answer after 10 days: mark NO RESPONSE", to: "NO RESPONSE" });
      else if (lead.stageFollowups < steps.length && age >= steps[lead.stageFollowups] && !capped)
        out.push({ kind: "followup", label: `Nudge (day ${steps[lead.stageFollowups]})`, template: "nudge" });
    }
    if (lead.status === "QUOTE SENT") {
      const steps = [2, 7, 14];
      if (lead.stageFollowups >= steps.length || (capped && age >= 14)) {
        // The final check-in goes out on day 14; give the customer two days to answer it.
        if (age >= 16) out.push({ kind: "close", label: "No answer to the final check-in: mark NO RESPONSE", to: "NO RESPONSE" });
      } else if (age >= steps[lead.stageFollowups] && !capped)
        out.push({ kind: "followup", label: `Quote check-in (day ${steps[lead.stageFollowups]})`, template: "quote" });
    }
    if (lead.status === "BOOKED" && lead.bookedFor && lead.bookedFor - now <= DAY && lead.bookedFor > now)
      out.push({ kind: "reminder", label: "Visit reminder (day before)", template: "reminder" });
    if (lead.complaint && !lead.complaintResolved)
      out.push({ kind: "complaint", label: "Complaint logged: call the customer, then mark it resolved" });
    if (lead.status === "COMPLETED" && !lead.complaint) {
      if (lead.reviewAsks === 0 && age >= 2) out.push({ kind: "review", label: "Thank-you and review request", template: "review" });
      else if (lead.reviewAsks === 1 && age >= 9) out.push({ kind: "review", label: "Review reminder (day 9)", template: "review" });
    }
    return out;
  }

  function templateFor(lead) {
    return { "Emergency repair": "A", "Replacement or install quote": "B", "Maintenance booking": "C" }[lead.type] || "C";
  }

  const STOP = "Reply STOP and we won't message again.";
  function fill(text, lead, s) {
    const first = (lead.name || "").split(/\s+/)[0] || "there";
    return text.replace(/\[Name\]/g, first).replace(/\[Business\]/g, s.business || "[Business]")
      .replace(/\[Owner name\]/g, s.owner || "[Owner name]").replace(/\[phone\]/g, s.phone || "[phone]")
      .replace(/\[system\]/g, lead.system || "system").replace(/\[address\/area\]/g, lead.address || "your home");
  }
  // From the design (note #4). Square brackets left in a draft must be filled in by the owner before approval.
  const TEMPLATES = {
    A: "Hi [Name], thanks for contacting [Business]. We're sorry about the trouble with your [system]. We can send a technician [time window — only if you can confirm availability]. To confirm, please reply with the address and whether the unit is running at all. - [Owner name], [Business], [phone]",
    B: "Hi [Name], thanks for asking about a [replacement / new system] at [address/area]. To give an accurate quote we need a short visit. Could you tell us the approximate home size, the current system type and age if known, and send any photos of the unit? We can visit on [dates offered]. We'll send the quote in writing within [your turnaround]. - [Owner name], [Business], [phone]",
    C: "Hi [Name], thanks for contacting [Business] about a maintenance visit. We have openings on [dates/times]. Reply with the one that suits you, plus your address and system type, and we'll confirm. - [Owner name], [Business], [phone]",
    nudge: "Hi [Name], just following up on your enquiry with [Business]. If you'd still like help, reply with a good time and we'll take it from there. - [Owner name], [Business]",
    quote: "Hi [Name], just checking whether you had any questions about the quote we sent. Happy to adjust or explain anything. - [Owner name], [Business]",
    reminder: "Hi [Name], a reminder that [Business] is booked to visit [visit time]. Reply if you need to change it. - [Owner name], [Business]",
    review: "Hi [Name], thank you for choosing [Business]. If you were happy with the work, a short review would mean a lot to a local business: [review link]. - [Owner name], [Business]",
  };
  function draft(key, lead, settings) {
    let t = fill(TEMPLATES[key], lead, settings);
    if (key === "reminder" && lead.bookedFor) t = t.replace("[visit time]", azFormat(lead.bookedFor));
    if (settings.roc) t += ` ROC #${settings.roc}.`;
    return t + "\n\n" + STOP;   // every outbound message names the business and says how to opt out
  }
  const unfilled = (text) => (text.match(/\[[^\]]+\]/g) || []);

  function dataGaps(lead) {
    return Object.keys(IMPORTANT).filter((k) => !String(lead[k] || "").trim()).map((k) => IMPORTANT[k]);
  }

  function azFormat(t) {
    const d = new Date(t + AZ_OFFSET);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  }
  const azDate = (t) => azFormat(t).slice(0, 10);

  /* The morning report, section by section, as in the design. No trends or percentages. */
  function dailyReport(leads, now, settings) {
    const today = azDate(now), yesterday = azDate(now - DAY);
    const recv = (l) => azDate(l.received);
    const closedYesterday = leads.filter((l) => ["WON", "LOST", "NO RESPONSE", "OUT OF AREA"].includes(l.status) && azDate(l.statusSince) === yesterday);
    return {
      business: settings.business || "", date: today,
      headline: {
        newYesterday: leads.filter((l) => recv(l) === yesterday).length,
        awaitingFirstReply: leads.filter((l) => l.status === "NEW").length,
        quotesOpen: leads.filter((l) => l.status === "QUOTE SENT").length,
        bookedToday: leads.filter((l) => l.status === "BOOKED" && l.bookedFor && azDate(l.bookedFor) === today).length,
        wonYesterday: closedYesterday.filter((l) => l.status === "WON").length,
        lostYesterday: closedYesterday.filter((l) => l.status !== "WON").length,
      },
      complaints: leads.filter((l) => l.complaint && !l.complaintResolved).map((l) => ({ id: l.id, name: l.name, contact: l.contact })),
      overdue: leads.map((l) => ({ l, od: overdue(l, now) })).filter((x) => x.od)
        .sort((a, b) => b.od.hours - a.od.hours)
        .map(({ l, od }) => ({ id: l.id, name: l.name, type: l.type, hours: od.hours, action: `Approve reply ${templateFor(l)} and call` })),
      followUps: leads.flatMap((l) => dueActions(l, now).filter((a) => ["followup", "review", "reminder", "close"].includes(a.kind))
        .map((a) => ({ id: l.id, name: l.name, label: a.label, template: a.template || null }))),
      bookedToday: leads.filter((l) => l.status === "BOOKED" && l.bookedFor && azDate(l.bookedFor) === today)
        .sort((a, b) => a.bookedFor - b.bookedFor)
        .map((l) => ({ id: l.id, time: azFormat(l.bookedFor).slice(11), name: l.name, address: l.address, issue: l.problem })),
      quotesOpen: leads.filter((l) => l.status === "QUOTE SENT")
        .map((l) => ({ id: l.id, name: l.name, amount: l.quote, days: Math.floor((now - l.statusSince) / DAY) })),
      closedYesterday: closedYesterday.map((l) => ({ id: l.id, name: l.name, outcome: l.status, reason: l.reason })),
      dataGaps: leads.filter((l) => !CLOSED.has(l.status) && dataGaps(l).length).map((l) => ({ id: l.id, name: l.name, missing: dataGaps(l) })),
    };
  }

  /* The next thing the schedule will ask for, and when, even if it isn't due yet. */
  function nextStep(lead, now) {
    const due = dueActions(lead, now);
    if (due.length) return { label: due[0].label, at: now, due: true };
    if (CLOSED.has(lead.status) || lead.status === "DO NOT CONTACT") return null;
    if (lead.awaitingUs) return { label: "Answer the customer", at: now, due: true };
    const since = lead.statusSince, capped = lead.unsolicited >= MAX_UNSOLICITED;
    const at = (days, label) => ({ label, at: since + days * DAY, due: false });
    if (lead.status === "REPLIED" || lead.status === "QUALIFYING") {
      const steps = [2, 5];
      return lead.stageFollowups < steps.length && !capped ? at(steps[lead.stageFollowups], `Nudge (day ${steps[lead.stageFollowups]})`)
        : at(10, "Mark NO RESPONSE if still no answer");
    }
    if (lead.status === "QUOTE SENT") {
      const steps = [2, 7, 14];
      return lead.stageFollowups < steps.length && !capped ? at(steps[lead.stageFollowups], `Quote check-in (day ${steps[lead.stageFollowups]})`)
        : at(16, "Mark NO RESPONSE if still no answer");
    }
    if (lead.status === "BOOKED" && lead.bookedFor) return lead.bookedFor - DAY > now
      ? { label: "Visit reminder", at: lead.bookedFor - DAY, due: false } : { label: "Visit", at: lead.bookedFor, due: false };
    if (lead.status === "WON") return { label: "Do the job, then mark COMPLETED", at: null, due: false };
    if (lead.status === "COMPLETED" && !lead.complaint) {
      if (lead.reviewAsks === 0) return at(2, "Thank-you and review request");
      if (lead.reviewAsks === 1) return at(9, "Review reminder");
    }
    return null;
  }

  function logComplaint(lead, now, note) {
    lead.complaint = true; lead.complaintResolved = false;
    lead.history.push({ at: now, event: "Complaint logged", detail: (note || "") + " (review requests stopped)" });
    return lead;
  }
  function resolveComplaint(lead, now, note) {
    if (!lead.complaint) throw new WorkflowError("No complaint logged.");
    lead.complaintResolved = true;   // review requests stay stopped for this customer
    lead.history.push({ at: now, event: "Complaint resolved", detail: note || "" });
    return lead;
  }


  /* Typed-in quote dollars only. Nothing estimated, no win-rate guesses. */
  function setQuote(lead, amount, now) {
    const n = Number(amount);
    if (lead.status !== "QUOTE SENT" && lead.status !== "WON" && lead.status !== "BOOKED") throw new WorkflowError("Quote amounts can be recorded once a visit is booked or a quote is sent.");
    if (!(n > 0) || !Number.isFinite(n)) throw new WorkflowError("Quote amount must be positive");
    lead.quote = n;
    lead.history.push({ at: now, event: "Quote amount recorded", detail: "$" + n });
    return lead;
  }
  function quoteTotals(leads) {
    const open = leads.filter((l) => l.status === "QUOTE SENT");
    const priced = open.filter((l) => l.quote > 0);
    return { openCount: open.length, pricedCount: priced.length, unpricedCount: open.length - priced.length,
      openValue: priced.reduce((a, l) => a + l.quote, 0) };
  }
  /* Quotes whose check-in is due (day 2/7/14), biggest typed amount first; unpriced ones last. */
  function callFirst(leads, now) {
    return leads.filter((l) => l.status === "QUOTE SENT")
      .map((l) => ({ l, due: dueActions(l, now).find((a) => a.kind === "followup" || a.kind === "close") }))
      .filter((x) => x.due)
      .sort((a, b) => (b.l.quote || 0) - (a.l.quote || 0))
      .map(({ l, due }) => ({ id: l.id, name: l.name, contact: l.contact, amount: l.quote || null, label: due.label, template: due.template || null }));
  }

  /* Emergency enquiries still waiting for a first reply, oldest first. */
  function emergencies(leads) {
    return leads.filter((l) => l.status === "NEW" && l.type === "Emergency repair").sort((a, b) => a.received - b.received);
  }

  /* The daily report as plain text, for pasting into a text message or email. */
  function reportText(r) {
    const h = r.headline, out = [];
    out.push(`Daily report: ${r.business || "Lead Desk"}, ${r.date} (Arizona time)`);
    out.push(`New yesterday ${h.newYesterday} | Awaiting first reply ${h.awaitingFirstReply} | Quotes open ${h.quotesOpen} | Booked today ${h.bookedToday} | Closed yesterday: ${h.wonYesterday} won, ${h.lostYesterday} lost`);
    const sec = (title, rows) => { out.push("", title); out.push(...(rows.length ? rows.map((x) => "- " + x) : ["- none"])); };
    if (r.complaints.length) sec("COMPLAINTS, call today", r.complaints.map((c) => `${c.id} ${c.name}, ${c.contact}`));
    sec("1. OVERDUE, act now", r.overdue.map((o) => `${o.id} ${o.name}, ${o.type}, waiting ${o.hours} h: ${o.action}`));
    sec("2. Follow-ups due", r.followUps.map((f) => `${f.id} ${f.name}: ${f.label}`));
    sec("3. Booked today", r.bookedToday.map((b) => `${b.time} ${b.id} ${b.name}, ${b.address || "no address"}: ${b.issue}`));
    sec("4. Quotes open", r.quotesOpen.map((q) => `${q.id} ${q.name}: ${q.amount ? "$" + q.amount.toLocaleString("en-US") : "amount not recorded"}, day ${q.days}`));
    sec("5. Closed yesterday", r.closedYesterday.map((c) => `${c.id} ${c.name}: ${c.outcome}${c.reason ? " (" + c.reason + ")" : ""}`));
    sec("6. Missing details", r.dataGaps.map((g) => `${g.id} ${g.name}: ${g.missing.join(", ")}`));
    return out.join("\n");
  }

  /* A backup file restores exactly what was saved, or nothing. */
  function parseBackup(text) {
    let d;
    try { d = JSON.parse(text); } catch (e) { throw new WorkflowError("That file isn't a Lead Desk backup."); }
    if (!d || d.app !== "Lead Desk" || !Array.isArray(d.leads) || typeof d.settings !== "object")
      throw new WorkflowError("That file isn't a Lead Desk backup.");
    for (const l of d.leads) {
      if (!l || typeof l.id !== "string" || !STATUSES.includes(l.status) || typeof l.received !== "number" || !Array.isArray(l.history))
        throw new WorkflowError("The backup is damaged: a lead is incomplete. Nothing was restored.");
    }
    return d;
  }

  root.LeadDesk = { setQuote, quoteTotals, callFirst, logComplaint, resolveComplaint, nextStep, emergencies, reportText, parseBackup, STATUSES, TYPES, SOURCES, REQUIRED, IMPORTANT, MOVES, TEMPLATES, MAX_UNSOLICITED, HOUR, DAY,
    WorkflowError, newLead, setStatus, customerReplied, recordSent, canSend, dueActions, overdue, draft, unfilled,
    dataGaps, dailyReport, inServiceArea, quietHours, azFormat, azDate, missing };
})(typeof window !== "undefined" ? window : globalThis);
