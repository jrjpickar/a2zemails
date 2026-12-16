const { authJson, readAccess, findAccess, withHealth } = require("../lib/auth");
const { verifyInboxRequest, respond } = require("../lib/inbox-bridge");

exports.handler = withHealth("inbox-lead-options", async (event) => {
  const { booking, error } = await verifyInboxRequest(event);
  if (error) return error;
  try {
    const entries = await readAccess(event, { fresh: true, strict: true });
    const requester = findAccess(entries, { email: booking.requestedBy });
    if (!requester?.userId) return respond(403, "Estimating Desk access required.");
    const publicUser = user => ({ email:user.email, name:user.name || user.email });
    const users = entries.filter(user=>user.userId && typeof user.email === "string").map(publicUser);
    return authJson(200, { users, self:publicUser(requester) });
  } catch { return respond(503, "Desk access list is unavailable. Try again."); }
});
