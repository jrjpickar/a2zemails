const { signSession, authJson, readAccess, findAccess } = require("../lib/auth");
const { verifyInboxRequest, respond } = require("../lib/inbox-bridge");
const { deskCandidates, findLeadDuplicates, publicMatch, companyKey } = require("../lib/lead-duplicates");
const { cleanOtherGc, dueDateStore, listRecords } = require("../lib/due-dates");
const { handler: bookJob } = require("./ghl-job");

// ---- Link mode: book the lead as another GC on an open Desk job ----------
// Inbox sends linkToOpportunityId (an id from inbox-lead-duplicates). The Desk's
// own add_gc action does the work on the group primary, so address, project,
// plan link, due date and assigned user all come from the parent.
//   200 { ok: true }             booked (or the same request was booked before)
//   409 { error, reason }        nothing booked; reasons: parent_not_found,
//                                parent_not_synced, parent_change_order,
//                                parent_closed, already_on_job
//   400 / 403                    bad request / no Desk access
//   503                          Desk access list or candidate list unreadable
//   502                          add_gc was not confirmed
const LINK_ID = /^[A-Za-z0-9_:.-]{1,100}$/;
const GC_LIMITS = { companyName:120, firstName:60, lastName:60, email:160, phone:20, contactType:60, temperature:10 };
const CLOSED_STAGE = /^(job completed|cancelled|priced too low|proposal declined|ghosted)/i;
const last10 = (v) => { const d = String(v || "").replace(/\D/g, ""); return d.length >= 10 ? d.slice(-10) : ""; };
const alnum = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const clip = (v, n) => String(v).length > n ? String(v).slice(0, n - 1) + "…" : String(v);

async function linkedBooking(event, context, booking, headers) {
  const linkId = booking.linkToOpportunityId;
  if (typeof linkId !== "string" || !LINK_ID.test(linkId) || !/^[a-f0-9]{64}$/.test(booking.id || "")) return respond(400, "Invalid booking.");
  if (booking.allowDuplicate !== undefined) return respond(400, "Invalid booking options.");
  if (booking.multipleGcs !== true || booking.selectedAssignedUserId !== undefined || booking.sessionUserId !== undefined) return respond(400, "Invalid booking options.");
  if (booking.other_gcs !== undefined && (!Array.isArray(booking.other_gcs) || booking.other_gcs.length)) return respond(400, "Invalid other GCs.");
  const gcKeys = Object.keys(GC_LIMITS);
  if (typeof booking.companyName !== "string" || !booking.companyName.trim()) return respond(400, "Invalid booking.");
  for (const key of gcKeys) {
    const v = booking[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || v.length > GC_LIMITS[key] || /[\x00-\x1f\x7f]/.test(v)) return respond(400, "Invalid GC details.");
  }
  if (booking.email && !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(booking.email)) return respond(400, "Invalid GC details.");
  if (booking.temperature && !["Cold", "Warm", "Hot", "VIP"].includes(booking.temperature)) return respond(400, "Invalid GC details.");
  let requester, assignee;
  try {
    const users = await readAccess(event, { fresh: true, strict: true });
    requester = findAccess(users, { email: booking.requestedBy });
    if (!requester?.userId) return respond(403, "Estimating Desk access required.");
    // assignedUserEmail is not sent in link mode (blank = the job's user); honor it only when present.
    if (booking.assignedUserEmail !== undefined) {
      const email = booking.assignedUserEmail;
      if (typeof email !== "string" || email.length > 254 || !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email)) return respond(400, "Choose a valid assigned user.");
      assignee = findAccess(users, { email: email.trim().toLowerCase() });
      if (!assignee?.userId) return respond(400, "Choose a current Estimating Desk user.");
    }
  } catch { return respond(503, "Desk access list is unavailable. Try again."); }
  const gc = cleanOtherGc({
    key: "inbox-" + booking.id.slice(0, 32), // Inbox request id = dedupe key
    companyName: booking.companyName, firstName: booking.firstName, lastName: booking.lastName, phone: booking.phone,
    email: booking.email, contactType: booking.contactType, temperature: booking.temperature,
    ...(assignee ? { assignedUserId: assignee.userId } : {}),
  });
  if (!gc) return respond(400, "The GC needs a valid phone and a company name.");

  let candidates, records;
  try {
    candidates = await deskCandidates(event, { fresh: true });
    records = await listRecords(dueDateStore(event));
  } catch (e) {
    console.error("inbox-lead-booking: Desk data unavailable", e && e.message);
    return respond(503, "The Estimating Desk could not be read. Try again.");
  }
  const byId = new Map(candidates.map((c) => [c.id, c]));
  const matched = byId.get(linkId);
  if (!matched) return respond(409, "That job is no longer on the Estimating Desk. Pick another match or create a new lead.", { reason: "parent_not_found" });
  // Group primary: the matched opportunity's own gcPrimaryId, else the job that lists it as a GC, else itself.
  const own = records.find((r) => r.opportunityId === linkId);
  const lister = records.find((r) => r.opportunityId && (r.otherGcs || []).some((g) => g.opportunityId === linkId));
  const primaryId = (own && own.gcPrimaryId) || (lister && lister.opportunityId) || linkId;
  const parent = byId.get(primaryId);
  if (!parent) return respond(409, "The job's primary GC could not be found on the Estimating Desk.", { reason: "parent_not_found" });
  const label = parent.name || parent.address || "that job";
  if (parent.source !== "opportunity" || /^(pending|booking)[-:]/.test(primaryId)) {
    return respond(409, "That job has not synced from GHL yet. Try again in a few minutes.", { reason: "parent_not_synced" });
  }
  if (parent.isChangeOrder || parent.pipelineId === "Nvk3EKhRzg5omo4BLCOK") {
    return respond(409, "A change order cannot take another GC.", { reason: "parent_change_order" });
  }
  if (["lost", "abandoned"].includes(parent.status) || CLOSED_STAGE.test(parent.stage || "")) {
    return respond(409, `${clip(label, 120)} is closed or lost. Pick an open job or create a new lead.`, { reason: "parent_closed" });
  }
  const primaryRec = records.find((r) => r.opportunityId === primaryId);
  const groupGcs = (primaryRec && primaryRec.otherGcs) || [];
  // Same request already booked (Inbox retry): success, nothing added twice.
  if (groupGcs.some((g) => g.key === gc.key)) return authJson(200, { ok: true });
  // Everyone already on the job: the primary, each GC on it, and any linked opportunity's own contact.
  const onJob = [{ company: parent.company, phone: parent.phone }];
  for (const g of groupGcs) {
    onJob.push({ company: g.companyName, phone: g.phone });
    const c = g.opportunityId && byId.get(g.opportunityId);
    if (c) onJob.push({ company: c.company, phone: c.phone });
  }
  if (matched !== parent) onJob.push({ company: matched.company, phone: matched.phone });
  const newCompany = companyKey(gc.companyName) || alnum(gc.companyName), newPhone = last10(gc.phone);
  const sameCompany = onJob.some((x) => newCompany && (companyKey(x.company) || alnum(x.company)) === newCompany);
  const samePhone = onJob.some((x) => newPhone && last10(x.phone) === newPhone);
  if (sameCompany || samePhone) {
    return respond(409, clip(`${gc.companyName} is already on this job (${label}) with the same ${sameCompany ? "company" : "phone number"}.`, 300), { reason: "already_on_job" });
  }

  const session = signSession({ id: requester.userId, email: requester.email, name: requester.name });
  const result = await bookJob({
    ...event,
    headers: { ...headers, "x-a2z-session": session },
    body: JSON.stringify({
      action: "add_gc", opportunity_id: primaryId,
      address: parent.address || parent.name || "", projectName: parent.projectName || "",
      gc,
    }),
  }, context);
  if (result.statusCode !== 200) return respond(502, "Desk booking was not confirmed.");
  let data;
  try { data = JSON.parse(result.body); } catch { return respond(502, "Desk booking was not confirmed."); }
  return data.ok === true ? authJson(200, { ok: true }) : respond(502, "Desk booking was not confirmed.");
}

exports.handler = async (event, context) => {
  const { booking, access, headers, error } = await verifyInboxRequest(event, { maxBody: 36000 });
  if (error) return error;
  if (booking.linkToOpportunityId !== undefined) return linkedBooking(event, context, booking, headers);
  if (!/^[a-f0-9]{64}$/.test(booking.id || "") || !/^\d{4}-\d{2}-\d{2}$/.test(booking.dueDate || "")) {
    return respond(400, "Invalid booking.");
  }
  const keys = ["address", "projectName", "dueDate", "companyName", "firstName", "lastName", "email", "phone", "contactType", "planhubLink", "photosLink"];
  if (!booking.address?.trim() || !booking.companyName?.trim() ||
      keys.some(key => typeof booking[key] !== "string" || booking[key].length > 2000)) return respond(400, "Invalid booking.");
  let requester, assignee;
  try {
    const users = await readAccess(event, { fresh: true, strict: true });
    requester = findAccess(users, { email: booking.requestedBy });
    if (!requester?.userId) return respond(403, "Estimating Desk access required.");
    const email = booking.assignedUserEmail === undefined ? requester.email : booking.assignedUserEmail;
    if (typeof email !== "string" || email.length > 254 || !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email)) return respond(400, "Choose a valid assigned user.");
    assignee = findAccess(users, { email: email.trim().toLowerCase() });
    if (!assignee?.userId) return respond(400, "Choose a current Estimating Desk user.");
  } catch { return respond(503, "Desk access list is unavailable. Try again."); }
  if (booking.selectedAssignedUserId !== undefined || booking.sessionUserId !== undefined ||
      booking.multipleGcs !== undefined && typeof booking.multipleGcs !== "boolean") return respond(400, "Invalid booking options.");
  const extras = booking.other_gcs === undefined ? [] : booking.other_gcs;
  if (!Array.isArray(extras) || extras.length > 20 || extras.length && booking.multipleGcs !== true) return respond(400, "Invalid other GCs.");
  const limits = { contactId:64, companyName:120, firstName:60, lastName:60, email:160, phone:20, temperature:10 };
  const otherGcs = [];
  for (const gc of extras) {
    if (!gc || typeof gc !== "object" || Array.isArray(gc) || Object.keys(gc).some(key=>!Object.hasOwn(limits,key)) ||
        Object.entries(gc).some(([key,value])=>typeof value !== "string" || value.length > limits[key] || /[\x00-\x1f\x7f]/.test(value)) ||
        gc.email && !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(gc.email) ||
        gc.contactId && !/^[a-zA-Z0-9_-]{1,64}$/.test(gc.contactId) ||
        gc.temperature && !["Cold","Warm","Hot","VIP"].includes(gc.temperature)) return respond(400, "Invalid other GC details.");
    const clean = cleanOtherGc(gc);
    if (!clean) return respond(400, "Each other GC needs a valid phone or existing contact, and a company or full name.");
    otherGcs.push(clean);
  }
  // Same address and company already on the Desk: book only once the user has
  // confirmed in the Inbox that it is a new bid. A Desk that cannot be read is
  // not treated as "no duplicates".
  if (booking.allowDuplicate !== true) {
    let matches;
    try { matches = findLeadDuplicates(booking, await deskCandidates(event, { fresh: true })); }
    catch (e) {
      console.error("inbox-lead-booking: duplicate check failed", e && e.message);
      return respond(409, "The Estimating Desk could not be checked for duplicates. Try again, or confirm to send anyway.", { reason: "duplicate_check_failed" });
    }
    const exact = matches.filter((m) => m.reason === "same_address_company");
    if (exact.length) {
      return respond(409, "This address and company are already on the Estimating Desk. Review the matches, then confirm to send anyway.",
        { reason: "possible_duplicate", matches: exact.map(publicMatch) });
    }
  }
  const session = signSession({ id: requester.userId, email: requester.email, name: requester.name });
  const result = await bookJob({
    ...event,
    headers: { ...headers, "x-a2z-session": session },
    body: JSON.stringify({
      ...Object.fromEntries(keys.map(key => [key, booking[key]])),
      // Optional (Create New Lead form); ghl-job normalizes it to Cold / Warm / Hot / VIP.
      ...(["Cold", "Warm", "Hot", "VIP"].includes(booking.temperature) ? { temperature: booking.temperature } : {}),
      action: "create_job", opportunity_id: "booking-inbox-" + booking.id.slice(0, 32),
      multipleGcs: booking.multipleGcs === true,
      other_gcs: otherGcs,
      selectedAssignedUserId: assignee.userId,
    }),
  }, context);
  if (result.statusCode !== 200) return respond(502, "Desk booking was not confirmed.");
  let data;
  try { data = JSON.parse(result.body); } catch { return respond(502, "Desk booking was not confirmed."); }
  return data.ok === true ? authJson(200, { ok: true }) : respond(502, "Desk booking was not confirmed.");
};

// ---- Server error tracking (Admin -> Health) ----
exports.handler = require("../lib/auth").withHealth("inbox-lead-booking", exports.handler);
