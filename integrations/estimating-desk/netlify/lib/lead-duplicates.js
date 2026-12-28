"use strict";
// Possible duplicates for a lead the Inbox is about to book.
//
// Reads what the Desk itself knows: every pipeline's opportunities (core when
// USE_CORE_STORAGE is on, else GHL) plus the Desk's booking records, so a
// booking that Make has not turned into a GHL opportunity yet still counts.
// Matching uses the same addressMatch() as + New Opportunity.

const core = require("./core-store");
const { addressMatch, parseAddress, similarity } = require("./address-match");
const { locationId: deskLocationId } = require("./auth");
const { GHL_BASE, dueDateStore, listRecords, isValidDate, projectNameFieldId, readCustomField, resolveProjectNameFieldId } = require("./due-dates");

const GHL_API_VERSION = "2021-07-28";
const CACHE_MS = 60 * 1000;
const MAX_PAGES = 25;
const RANK = { same_address_company: 0, same_address: 1, same_building: 2, same_project_name: 3, same_contact: 4, similar_name: 5 };

const text = (v) => String(v == null ? "" : v).trim();
const flat = (v) => text(v).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// "Alpha Builders, Inc." and "alpha builders llc" are the same company.
const companyKey = (v) => flat(v).replace(/\b(inc|llc|co|corp|corporation|company|ltd|construction|builders|contracting|contractors|group|the)\b/g, "").replace(/\s+/g, " ").trim();

/* ---------- matching (pure) ---------- */

// Same code as index.html, between NAME-CHECK START/END. tests/lead-duplicates.cjs
// fails if the two copies drift apart.
/* NAME-CHECK START */
const similarNames = (() => {
  // Words that say nothing about which job it is.
  const GENERIC = new Set(("a an and at by for from in of on or the to with re fw fwd new job jobs project proposal bid bids bidding itb rfp rfq rfi " +
    "invitation invite request quote estimate change order addendum due demo demolition demolish removal remove interior exterior selective " +
    "remodel renovation improvement improvements tenant ti construction work scope phase suite ste unit building bldg floor " +
    "st street ave avenue rd road dr drive blvd boulevard ln lane ct court pl place pkwy parkway hwy highway cir circle ter way n s e w north south east west").split(" "));
  const startsWithNumber = (v) => /^\s*\d/.test(String(v || ""));
  const nameWords = (v) => String(v || "").toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter((w) => w.length > 2 && !/^\d+$/.test(w) && !GENERIC.has(w));
  // Same word, a longer form ("apartment" / "apartments"), or one typo in a long word.
  // Words with digits ("b12", "tower12") must be equal.
  function sameWord(a, b) {
    if (a === b) return true;
    const short = Math.min(a.length, b.length), gap = Math.abs(a.length - b.length);
    if (short < 4 || gap > 2 || /\d/.test(a + b)) return false;
    return a.startsWith(b) || b.startsWith(a) || (short >= 7 && gap <= 1 && similarity(a, b) >= 0.85);
  }

  // Candidates that share words with the lead's project name or street name.
  // Returns Map(candidate -> score); rarer shared words score higher. A word many
  // jobs use ("center", a city) cannot make a match by itself. Two addresses are
  // left to addressMatch(): the same street with another number is another job.
  function similarNames(lead, candidates) {
    const own = [...new Set(nameWords(lead.projectName))];
    const street = nameWords(parseAddress(String(lead.address || "")).core).filter((w) => !own.includes(w));
    const leadIsAddress = startsWithNumber(lead.projectName);
    const words = [...own.map((w) => ({ w, street: leadIsAddress })), ...street.map((w) => ({ w, street: true }))];
    if (!words.length) return new Map();
    const rows = (candidates || []).map((c) => {
      const names = [c.projectName, c.name].filter(Boolean);
      const named = names.filter((n) => !startsWithNumber(n)).flatMap(nameWords);
      const all = named.concat(names.filter(startsWithNumber).flatMap((n) => nameWords(parseAddress(n).core)));
      return { c, hits: words.map((x) => (x.street ? named : all).some((b) => sameWord(x.w, b))) };
    });
    const uses = words.map((_, i) => rows.filter((r) => r.hits[i]).length);
    const common = Math.max(5, rows.length * 0.02);
    const scores = new Map();
    for (const { c, hits } of rows) {
      const shared = words.map((x, i) => i).filter((i) => hits[i]);
      const rare = shared.filter((i) => uses[i] <= common);
      if (!rare.length || (shared.length < 2 && words[shared[0]].w.length < 4)) continue;
      scores.set(c, shared.reduce((sum, i) => sum + Math.log(1 + rows.length / uses[i]), 0));
    }
    return scores;
  }
  return Object.assign(similarNames, { nameWords, sameWord });
})();
/* NAME-CHECK END */

// Jobs of the person (or company domain) an email is from. Most jobs are named
// by address, so "Northridge O'Reilly's RFI" matches no name, but its sender
// and the city do. Returns the jobs that share the most words with the subject;
// with no shared word, only a sender's single open job.
const SHARED_MAIL = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|att|sbcglobal|comcast|verizon|cox|protonmail|proton)\./;
function contactJobs(lead, candidates) {
  const email = text(lead.contactEmail).toLowerCase();
  const domain = email.split("@")[1] || "";
  if (!domain) return new Set();
  const words = [...new Set(similarNames.nameWords(`${text(lead.projectName)} ${text(lead.address)}`))];
  const jobs = [];
  for (const c of candidates || []) {
    const from = text(c.email).toLowerCase();
    const person = from === email;
    if (c.source !== "opportunity" || !(person || (!SHARED_MAIL.test(domain) && from.endsWith("@" + domain)))) continue;
    const names = similarNames.nameWords([c.name, c.projectName, c.address].map(text).join(" "));
    jobs.push({ c, person, shared: words.filter((w) => names.some((n) => similarNames.sameWord(w, n))).length });
  }
  const best = Math.max(0, ...jobs.map((j) => j.shared));
  if (best) return new Set(jobs.filter((j) => j.shared === best).map((j) => j.c));
  const open = jobs.filter((j) => j.person && j.c.status === "open");
  return new Set(open.length === 1 ? [open[0].c] : []);
}

// lead: { address, companyName, projectName, contactEmail? } (contactEmail: only the Inbox reader sends it)
// candidates: [{ id, source, name, projectName, address, company, contact, stage, status, updatedAt }]
function findLeadDuplicates(lead, candidates, limit = 8) {
  const target = parseAddress(text(lead.address));
  const company = companyKey(lead.companyName);
  const project = flat(lead.projectName);
  const similar = similarNames(lead, candidates);
  const theirs = contactJobs(lead, candidates);
  const out = [];
  for (const c of candidates || []) {
    // The opportunity name is usually the job address; the contact address is the fallback.
    const kinds = [c.address, c.name].filter(Boolean).map((a) => (target.flat ? addressMatch(target, a) : null));
    const kind = kinds.includes("same") ? "same" : kinds.includes("building") ? "building" : null;
    let reason = "";
    if (kind === "same") reason = company && companyKey(c.company) === company ? "same_address_company" : "same_address";
    else if (kind === "building") reason = "same_building";
    else if (project.length >= 6 && (flat(c.projectName) === project || flat(c.name) === project)) reason = "same_project_name";
    else if (theirs.has(c)) reason = "same_contact";
    else if (similar.has(c)) reason = "similar_name"; // a hint only: never blocks a booking
    if (reason) out.push({ c, reason });
  }
  return out
    .sort((a, b) => RANK[a.reason] - RANK[b.reason] ||
      (a.reason === "similar_name" ? similar.get(b.c) - similar.get(a.c) : 0) ||
      String(b.c.updatedAt || "").localeCompare(String(a.c.updatedAt || "")))
    .slice(0, limit)
    .map(({ c, reason }) => ({ ...c, reason }));
}

/* ---------- loading ---------- */

const headersFor = (token) => ({ Authorization: `Bearer ${token}`, Version: GHL_API_VERSION, Accept: "application/json" });

async function ghlJson(url, token) {
  const res = await fetch(url, { headers: headersFor(token), signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`GHL ${new URL(url).pathname} failed (${res.status})`);
  return res.json();
}

async function ghlPipelineOpportunities(token, locationId, pipelineId) {
  const all = [];
  const seen = new Set();
  let startAfter = "", startAfterId = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({ location_id: locationId, pipeline_id: pipelineId, status: "all", limit: "100" });
    if (startAfterId) { params.set("startAfterId", startAfterId); params.set("startAfter", String(startAfter)); }
    const data = await ghlJson(`${GHL_BASE}/opportunities/search?${params}`, token);
    const batch = data.opportunities || data.data || [];
    let fresh = 0;
    for (const o of batch) if (o && o.id && !seen.has(o.id)) { seen.add(o.id); all.push(o); fresh++; }
    const meta = data.meta || {};
    if (!fresh || batch.length < 100 || !meta.startAfterId || meta.startAfterId === startAfterId) return all;
    startAfterId = meta.startAfterId;
    startAfter = meta.startAfter ?? "";
  }
  // A partial list could hide the duplicate; fail instead of answering "none".
  throw new Error(`pipeline ${pipelineId} has more than ${MAX_PAGES * 100} opportunities`);
}

async function loadOpportunities({ token, locationId }) {
  if (core.coreEnabled()) {
    const sql = core.getSql();
    const pipelines = await core.listPipelines(sql);
    const lists = await Promise.all(pipelines.map((p) => core.listPipelineOpportunities(sql, p.id)));
    return { pipelines, opportunities: lists.flat() };
  }
  if (!token) throw new Error("GHL_PIT_TOKEN is not set");
  const { pipelines } = await ghlJson(`${GHL_BASE}/opportunities/pipelines?locationId=${encodeURIComponent(locationId)}`, token);
  if (!Array.isArray(pipelines)) throw new Error("GHL returned no pipelines");
  const lists = [];
  for (const p of pipelines) lists.push(await ghlPipelineOpportunities(token, locationId, p.id));
  return { pipelines, opportunities: lists.flat() };
}

function candidatesFrom({ pipelines, opportunities }, records) {
  const stageName = {};
  for (const p of pipelines || []) for (const s of p.stages || []) stageName[s.id] = s.name;
  const recordByOpp = {};
  for (const r of records) if (r && r.opportunityId) recordByOpp[r.opportunityId] = r;
  const fieldId = projectNameFieldId();
  const list = (opportunities || []).map((o) => {
    const c = o.contact || {};
    const r = recordByOpp[o.id] || {};
    const pipelineStage = text(stageName[o.pipelineStageId]);
    const value = (typeof o.monetaryValue === "number" || text(o.monetaryValue)) ? Number(o.monetaryValue) : NaN;
    return {
      pipelineStage, value: Number.isFinite(value) ? value : null,
      dueDate: isValidDate(r.dueDate) ? r.dueDate : "",
      id: o.id, source: "opportunity", name: text(o.name),
      projectName: text((fieldId && readCustomField(o, fieldId)) || r.projectName),
      address: text(c.address1 || c.address || o.address || r.jobAddress),
      // GHL first; the booking record fills what the GHL contact lacks.
      company: text(c.companyName || r.companyName),
      contact: text(c.name || [c.firstName, c.lastName].filter(Boolean).join(" ") || [r.firstName, r.lastName].filter(Boolean).join(" ")),
      email: text(c.email || r.email), phone: text(c.phone || r.clientPhone),
      stage: text(stageName[o.pipelineStageId] || o.status), status: text(o.status).toLowerCase(),
      updatedAt: text(o.updatedAt || o.createdAt),
    };
  });
  // Booked on the Desk but not yet an opportunity (Make still working, or failed).
  for (const r of records) {
    if (!r || r.opportunityId || !r.jobAddress) continue;
    list.push({
      id: "booking:" + text(r.bookingId), source: "booking", name: text(r.jobAddress), projectName: text(r.projectName),
      address: text(r.jobAddress), company: text(r.companyName),
      contact: [r.firstName, r.lastName].filter(Boolean).join(" "), email: text(r.email), phone: text(r.clientPhone),
      stage: "Booked, waiting for GHL", status: "open", updatedAt: text(r.bookedAt),
    });
  }
  return list;
}

let cache = null; // { at, candidates }
async function deskCandidates(event, { fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.candidates;
  const token = process.env.GHL_PIT_TOKEN;
  const locationId = deskLocationId();
  if (token) await resolveProjectNameFieldId(token, locationId).catch(() => {});
  const [loaded, records] = await Promise.all([
    loadOpportunities({ token, locationId }),
    listRecords(dueDateStore(event)),
  ]);
  const candidates = candidatesFrom(loaded, records);
  cache = { at: Date.now(), candidates };
  return candidates;
}

// Only what the Inbox panel shows.
const publicMatch = (m) => ({
  id: m.id, source: m.source, name: m.name, projectName: m.projectName, address: m.address, company: m.company,
  contact: m.contact, stage: m.stage, status: m.status, reason: m.reason,
  pipelineStage: m.pipelineStage, value: m.value, dueDate: m.dueDate,
});

const _resetCache = () => { cache = null; };

module.exports = { findLeadDuplicates, candidatesFrom, deskCandidates, publicMatch, companyKey, _resetCache };
