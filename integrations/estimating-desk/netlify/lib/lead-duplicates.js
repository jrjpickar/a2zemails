"use strict";
// Possible duplicates for a lead the Inbox is about to book.
//
// Reads what the Desk itself knows: every pipeline's opportunities (core when
// USE_CORE_STORAGE is on, else GHL) plus the Desk's booking records, so a
// booking that Make has not turned into a GHL opportunity yet still counts.
// Matching uses the same addressMatch() as + New Opportunity.

const core = require("./core-store");
const { addressMatch, parseAddress } = require("./address-match");
const { locationId: deskLocationId } = require("./auth");
const { GHL_BASE, dueDateStore, listRecords, isValidDate, projectNameFieldId, readCustomField, resolveProjectNameFieldId } = require("./due-dates");

const GHL_API_VERSION = "2021-07-28";
const CACHE_MS = 60 * 1000;
const MAX_PAGES = 25;
const RANK = { same_address_company: 0, same_address: 1, same_building: 2, same_project_name: 3 };

const text = (v) => String(v == null ? "" : v).trim();
const flat = (v) => text(v).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// "Alpha Builders, Inc." and "alpha builders llc" are the same company.
const companyKey = (v) => flat(v).replace(/\b(inc|llc|co|corp|corporation|company|ltd|construction|builders|contracting|contractors|group|the)\b/g, "").replace(/\s+/g, " ").trim();

/* ---------- matching (pure) ---------- */

// lead: { address, companyName, projectName }
// candidates: [{ id, source, name, projectName, address, company, contact, stage, status, updatedAt }]
function findLeadDuplicates(lead, candidates, limit = 8) {
  const target = parseAddress(text(lead.address));
  const company = companyKey(lead.companyName);
  const project = flat(lead.projectName);
  const out = [];
  for (const c of candidates || []) {
    // The opportunity name is usually the job address; the contact address is the fallback.
    const kinds = [c.address, c.name].filter(Boolean).map((a) => (target.flat ? addressMatch(target, a) : null));
    const kind = kinds.includes("same") ? "same" : kinds.includes("building") ? "building" : null;
    let reason = "";
    if (kind === "same") reason = company && companyKey(c.company) === company ? "same_address_company" : "same_address";
    else if (kind === "building") reason = "same_building";
    else if (project.length >= 6 && (flat(c.projectName) === project || flat(c.name) === project)) reason = "same_project_name";
    if (reason) out.push({ ...c, reason });
  }
  return out
    .sort((a, b) => RANK[a.reason] - RANK[b.reason] || String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
    .slice(0, limit);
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
