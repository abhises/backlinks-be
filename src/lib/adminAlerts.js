// Tells every admin about client milestones: an email plus a live event to
// the admin panel. Never throws: a failed alert must not break signup/billing.
const prisma = require('./prisma');
const wsManager = require('./ws');
const { sendAdminNewClientEmail, sendAdminCardAddedEmail } = require('./email');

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

module.exports = { notifyAdminsNewClient, notifyAdminsCardAdded };
