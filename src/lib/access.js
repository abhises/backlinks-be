// One place for "may this user use the paid features?". Access comes from:
//   - an ACTIVE Stripe subscription (including the Stripe free trial),
//   - an older no-card trial that hasn't ended (TRIALING + trialEndsAt),
//   - free Pro access granted by an admin (freeAccess, optional end date).
// Admins and beta mode are handled by the callers.

const hasFreeAccess = (user, now = new Date()) =>
  !!user?.freeAccess && (!user.freeAccessUntil || user.freeAccessUntil > now);

const hasPaidAccess = (user, now = new Date()) =>
  user?.subscriptionStatus === 'ACTIVE' ||
  (user?.subscriptionStatus === 'TRIALING' && !!user.trialEndsAt && user.trialEndsAt > now) ||
  hasFreeAccess(user, now);

// Signed up under the card-first rules but never added a card (no trial
// started, no subscription) and has no other access. Beta mode: callers.
const needsCard = (user, now = new Date()) =>
  !!user && user.role !== 'ADMIN' && !user.trialEndsAt && !user.stripeSubscriptionId && !hasPaidAccess(user, now);

// The same rule as a Prisma `where` on User, for queries (e.g. the matcher).
const paidAccessWhere = (now = new Date()) => ({
  OR: [
    { subscriptionStatus: 'ACTIVE' },
    { subscriptionStatus: 'TRIALING', trialEndsAt: { gt: now } },
    { freeAccess: true, freeAccessUntil: null },
    { freeAccess: true, freeAccessUntil: { gt: now } },
  ],
});

// Fields the checks above read.
const ACCESS_SELECT = {
  role: true, subscriptionStatus: true, trialEndsAt: true, freeAccess: true, freeAccessUntil: true,
};

module.exports = { hasFreeAccess, hasPaidAccess, needsCard, paidAccessWhere, ACCESS_SELECT };
