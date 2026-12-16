const { signSession, authJson, readAccess, findAccess } = require("../lib/auth");
const { verifyInboxRequest, respond } = require("../lib/inbox-bridge");
const { deskCandidates, findLeadDuplicates, publicMatch } = require("../lib/lead-duplicates");
const { cleanOtherGc } = require("../lib/due-dates");
const { handler: bookJob } = require("./ghl-job");

exports.handler = async (event, context) => {
  const { booking, access, headers, error } = await verifyInboxRequest(event, { maxBody: 36000 });
  if (error) return error;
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
