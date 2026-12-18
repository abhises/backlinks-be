// Tells every admin about client milestones: an email plus a live event to
// the admin panel. Never throws: a failed alert must not break signup/billing.
const prisma = require('./prisma');
const wsManager = require('./ws');
const { sendAdminNewClientEmail, sendAdminCardAddedEmail, sendAdminLoginWithoutCardEmail } = require('./email');
const { needsCard } = require('./access');
const { isBetaMode } = require('./platformMode');

// At most one "logged in without a card" alert per user per window, so a
// client retrying or refreshing doesn't flood admin inboxes. In memory only:
// a server restart just allows one more alert.
const LOGIN_ALERT_WINDOW_MS = 6 * 60 * 60 * 1000;
const lastLoginAlert = new Map();

const forEachAdmin = async (send) => {
  const admins = await prisma.user.findMany({
    where: { role: 'ADMIN' },
    select: { email: true, name: true },
  });
  admins.forEach((admin) => {
    send(admin).catch((err) => console.error('Non-fatal: admin alert email failed:', err.message || err));
  });
};

const notifyAdminsNewClient = async (user, method = 'email') => {
  try {
    if (user.role === 'ADMIN') return;
    const client = { id: user.id, name: user.name, email: user.email, method };
    wsManager.notifyAdminsEvent('new_client', { ...client, createdAt: new Date() });
    await forEachAdmin((admin) => sendAdminNewClientEmail(admin.email, admin.name, client));
  } catch (err) {
    console.error('Non-fatal: notifyAdminsNewClient failed:', err.message || err);
  }
};

const notifyAdminsCardAdded = async (user, { trialEndsAt = null, status = null } = {}) => {
  try {
    const client = { id: user.id, name: user.name, email: user.email, trialEndsAt, status };
    wsManager.notifyAdminsEvent('card_added', { ...client, createdAt: new Date() });
    await forEachAdmin((admin) => sendAdminCardAddedEmail(admin.email, admin.name, client));
  } catch (err) {
    console.error('Non-fatal: notifyAdminsCardAdded failed:', err.message || err);
  }
};

// Call after a successful login of an existing account.
const notifyAdminsLoginWithoutCard = async (user, method = 'email') => {
  try {
    if (!needsCard(user) || (await isBetaMode())) return;
    const now = Date.now();
    if (now - (lastLoginAlert.get(user.id) || 0) < LOGIN_ALERT_WINDOW_MS) return;
    lastLoginAlert.set(user.id, now);
    const client = { id: user.id, name: user.name, email: user.email, method, createdAt: user.createdAt };
    wsManager.notifyAdminsEvent('login_without_card', { ...client, loggedInAt: new Date() });
    await forEachAdmin((admin) => sendAdminLoginWithoutCardEmail(admin.email, admin.name, client));
  } catch (err) {
    console.error('Non-fatal: notifyAdminsLoginWithoutCard failed:', err.message || err);
  }
};

module.exports = { notifyAdminsNewClient, notifyAdminsCardAdded, notifyAdminsLoginWithoutCard };
