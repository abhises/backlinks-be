const prisma = require('../lib/prisma');
const { isBetaMode } = require('../lib/platformMode');
const { hasPaidAccess, ACCESS_SELECT } = require('../lib/access');

// Blocks core paid actions once a user's free trial has lapsed and they have
// no active Stripe subscription. Must run after authMiddleware.
const requireActiveAccess = async (req, res, next) => {
  try {
    if (await isBetaMode()) return next();

    const user = await prisma.user.findUnique({
      where: { id: req.user.userId },
      select: ACCESS_SELECT,
    });
    if (!user) return res.status(401).json({ error: 'User not found' });

    if (user.role === 'ADMIN') return next();

    if (!hasPaidAccess(user)) {
      return res.status(402).json({
        error: 'Your free trial has ended. Subscribe to continue.',
        code: 'SUBSCRIPTION_REQUIRED',
      });
    }

    next();
  } catch (err) {
    console.error('Error in requireActiveAccess:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

module.exports = requireActiveAccess;
