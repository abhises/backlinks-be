const prisma = require('../lib/prisma');
const stripe = require('../lib/stripe');
const { hasFreeAccess } = require('../lib/access');
const { sendAdminBroadcastEmail } = require('../lib/email');

const getSubscriptions = async (req, res) => {
  try {
    const users = await prisma.user.findMany({
      where: { role: { not: 'ADMIN' } },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        email: true,
        createdAt: true,
        subscriptionStatus: true,
        trialEndsAt: true,
        stripeCustomerId: true,
        stripeSubscriptionId: true,
        freeAccess: true,
        freeAccessUntil: true,
        teamMemberships: {
          select: { workspace: { select: { domain: true, websiteName: true } } },
        },
      },
    });

    const subscriptions = await Promise.all(users.map(async (u) => {
      let lastPayment = null;
      if (u.stripeCustomerId) {
        try {
          const invoices = await stripe.invoices.list({ customer: u.stripeCustomerId, limit: 1 });
          const inv = invoices.data[0];
          if (inv) {
            lastPayment = {
              amount: inv.amount_paid / 100,
              currency: inv.currency,
              status: inv.status,
              date: inv.status_transitions?.paid_at
                ? new Date(inv.status_transitions.paid_at * 1000)
                : new Date(inv.created * 1000),
              hostedInvoiceUrl: inv.hosted_invoice_url,
            };
          }
        } catch (err) {
          console.error(`Failed to fetch Stripe invoice for user ${u.id}:`, err.message);
        }
      }
      return {
        id: u.id,
        name: u.name,
        email: u.email,
        createdAt: u.createdAt,
        subscriptionStatus: u.subscriptionStatus,
        trialEndsAt: u.trialEndsAt,
        stripeCustomerId: u.stripeCustomerId,
        stripeSubscriptionId: u.stripeSubscriptionId,
        isFreeAccess: hasFreeAccess(u),
        freeAccessUntil: u.freeAccess ? u.freeAccessUntil : null,
        workspace: u.teamMemberships[0]?.workspace || null,
        lastPayment,
      };
    }));

    const stripeMode = /^(sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY || '') ? 'live' : 'test';

    res.json({ subscriptions, stripeMode });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const getStats = async (req, res) => {
  try {
    const usersCount = await prisma.user.count({ where: { role: { not: 'ADMIN' } } });
    const sitesCount = await prisma.workspace.count();
    const linksCount = await prisma.linkPlacement.count();

    res.json({
      users: usersCount,
      sites: sitesCount,
      links: linksCount,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }

};

const sendNotification = async (req, res) => {
  const { title, description } = req.body;
  if (!title || !description) {
    return res.status(400).json({ error: 'Title and description are required' });
  }

  try {
    const notification = await prisma.adminNotification.create({
      data: { title, description },
    });

    const wsManager = require('../lib/ws');
    await wsManager.broadcastGlobalNotification({
      type: 'admin_broadcast',
      id: notification.id,
      title,
      body: description,
      messageText: description, // for compatibility
      senderWorkspaceDomain: 'System Admin',
    });

    // Email every client too, not just whoever's online for the WS broadcast.
    // Fire-and-forget so one slow/failed send can't hold up the admin's response.
    prisma.user.findMany({
      where: { role: { not: 'ADMIN' } },
      select: { email: true, name: true, language: true },
    }).then((users) => Promise.allSettled(
      users.map((u) => sendAdminBroadcastEmail(u.email, u.name, title, description, u.language))
    )).catch((err) => console.error('Non-fatal: Error sending admin broadcast emails:', err.message || err));

    res.json({ success: true, message: 'Notification broadcasted successfully', notification });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const getNotifications = async (req, res) => {
  try {
    const notifications = await prisma.adminNotification.findMany({
      orderBy: { createdAt: 'desc' },
    });
    res.json({ notifications });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const getUsers = async (req, res) => {
  try {
    const users = await prisma.user.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        language: true,
        createdAt: true,
        subscriptionStatus: true,
        trialEndsAt: true,
        stripeSubscriptionId: true,
        freeAccess: true,
        freeAccessUntil: true,
        freeAccessNote: true,
        teamMemberships: {
          include: { workspace: true }
        }
      }
    });

    const usersWithCounts = await Promise.all(users.map(async (u) => {
      let rejectedIn = 0;
      let rejectedOut = 0;

      if (u.teamMemberships && u.teamMemberships.length > 0) {
        const wsId = u.teamMemberships[0].workspaceId;
        const rejectedThreads = await prisma.exchangeThread.findMany({
          where: { rejectedByWorkspaceId: wsId, status: 'REJECTED' }
        });
        for (const t of rejectedThreads) {
          if (t.receiverWorkspaceId === wsId) rejectedIn++;
          if (t.giverWorkspaceId === wsId) rejectedOut++;
        }
      }

      return {
        ...u,
        rejectedIn,
        rejectedOut
      };
    }));

    res.json({ users: usersWithCounts });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const getBacklinks = async (req, res) => {
  try {
    const backlinks = await prisma.linkPlacement.findMany({
      orderBy: { datePlaced: 'desc' },
      include: {
        giverWorkspace: true,
        receiverWorkspace: true,
      }
    });
    res.json({ backlinks });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const updateUser = async (req, res) => {
  const { name, email, role, language } = req.body;
  try {
    const updated = await prisma.user.update({
      where: { id: req.params.id },
      data: { name, email, role, language: language || undefined },
    });
    res.json({ user: updated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const deleteUser = async (req, res) => {
  try {
    const userId = req.params.id;

    // Cancel any active Stripe subscription first, so deleting the user
    // doesn't leave them being billed with no account left to show for it.
    const target = await prisma.user.findUnique({
      where: { id: userId },
      select: { stripeSubscriptionId: true },
    });
    if (target?.stripeSubscriptionId) {
      try {
        await stripe.subscriptions.cancel(target.stripeSubscriptionId);
      } catch (err) {
        // resource_missing: the subscription belongs to another Stripe
        // account (e.g. old test-mode data), so there is nothing to cancel.
        if (err.code === 'resource_missing') {
          console.warn(`Stripe subscription ${target.stripeSubscriptionId} for deleted user ${userId} not found in this Stripe account; nothing to cancel.`);
        } else {
          console.error(`Failed to cancel Stripe subscription for deleted user ${userId}:`, err.message);
        }
      }
    }

    // Find the user's workspaces
    const teamMemberships = await prisma.teamMember.findMany({
      where: { userId },
      select: { workspaceId: true }
    });

    const workspaceIds = teamMemberships.map(tm => tm.workspaceId);

    // 1. Delete all messages sent by this user
    await prisma.chatMessage.deleteMany({
      where: { senderUserId: userId }
    });

    if (workspaceIds.length > 0) {
      // 2. Delete all link placements associated with these workspaces
      await prisma.linkPlacement.deleteMany({
        where: {
          OR: [
            { giverWorkspaceId: { in: workspaceIds } },
            { receiverWorkspaceId: { in: workspaceIds } }
          ]
        }
      });

      // 3. Delete all exchange threads associated with these workspaces
      await prisma.exchangeThread.deleteMany({
        where: {
          OR: [
            { giverWorkspaceId: { in: workspaceIds } },
            { receiverWorkspaceId: { in: workspaceIds } }
          ]
        }
      });

      // 4. Finally delete the workspaces themselves
      await prisma.workspace.deleteMany({
        where: { id: { in: workspaceIds } }
      });
    }

    // 5. Delete the user
    await prisma.user.delete({ where: { id: userId } });

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const updateBacklink = async (req, res) => {
  const { sourceUrl, targetUrl, anchorText, linkType, status } = req.body;
  try {
    const updated = await prisma.linkPlacement.update({
      where: { id: req.params.id },
      data: { sourceUrl, targetUrl, anchorText, linkType, status },
    });
    res.json({ backlink: updated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const deleteBacklink = async (req, res) => {
  try {
    await prisma.linkPlacement.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const triggerMatching = async (req, res) => {
  try {
    const { runWeeklyMatching } = require('../jobs/matcher');
    const result = await runWeeklyMatching();
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const getSettings = async (req, res) => {
  try {
    let settings = await prisma.systemSettings.findUnique({ where: { id: 'singleton' } });
    if (!settings) {
      settings = await prisma.systemSettings.create({ data: { id: 'singleton' } });
    }
    res.json({ settings });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const updateSettings = async (req, res) => {
  const { cronExpression, matchAmount, rejectLimit, answerTimeoutDays, placementTimeoutDays, platformMode } = req.body;
  try {
    const settings = await prisma.systemSettings.upsert({
      where: { id: 'singleton' },
      update: { cronExpression, matchAmount, rejectLimit, answerTimeoutDays, placementTimeoutDays, platformMode },
      create: { id: 'singleton', cronExpression, matchAmount, rejectLimit, answerTimeoutDays, placementTimeoutDays, platformMode },
    });

    // Also re-initialize the cron job with the new expression
    const { initCron } = require('../jobs/matcher');
    initCron();

    res.json({ success: true, settings });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const getTickets = async (req, res) => {
  try {
    const tickets = await prisma.supportTicket.findMany({
      orderBy: { createdAt: 'desc' },
      include: { user: { select: { name: true, email: true } } },
    });
    res.json({ tickets });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const resolveTicket = async (req, res) => {
  try {
    const ticket = await prisma.supportTicket.update({
      where: { id: req.params.id },
      data: { status: 'RESOLVED' },
    });
    res.json({ ticket });
  } catch (err) {
    if (err.code === 'P2025') return res.status(404).json({ error: 'Ticket not found' });
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const getAllFeedback = async (req, res) => {
  try {
    const feedback = await prisma.feedback.findMany({
      orderBy: { createdAt: 'desc' },
      include: { user: { select: { name: true, email: true } } },
    });
    res.json({ feedback });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

// Every Stripe invoice (all users) from the last `months` months, newest first,
// with per-month totals. Invoices are matched to users by Stripe customer id.
const MAX_INVOICES = 2000;
const monthKey = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

const getTransactions = async (req, res) => {
  try {
    const months = Math.min(Math.max(parseInt(req.query.months, 10) || 12, 1), 36);
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1));

    const invoices = [];
    for await (const inv of stripe.invoices.list({
      limit: 100,
      created: { gte: Math.floor(start.getTime() / 1000) },
    })) {
      if (inv.status !== 'draft') invoices.push(inv);
      if (invoices.length >= MAX_INVOICES) break;
    }

    const customerIds = [...new Set(invoices
      .map(inv => (typeof inv.customer === 'string' ? inv.customer : inv.customer?.id))
      .filter(Boolean))];
    const users = await prisma.user.findMany({
      where: { stripeCustomerId: { in: customerIds } },
      select: {
        id: true, name: true, email: true, stripeCustomerId: true,
        teamMemberships: { select: { workspace: { select: { domain: true } } }, take: 1 },
      },
    });
    const userByCustomer = new Map(users.map(u => [u.stripeCustomerId, u]));

    // Month buckets, oldest first, so the page can show empty months too.
    const monthly = new Map();
    for (let i = 0; i < months; i++) {
      const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1));
      monthly.set(monthKey(d), { month: monthKey(d), revenue: 0, payments: 0, payers: new Set(), failed: 0 });
    }

    const currencies = new Set();
    const transactions = invoices.map(inv => {
      const customer = typeof inv.customer === 'string' ? inv.customer : inv.customer?.id;
      const user = userByCustomer.get(customer);
      const date = new Date(inv.created * 1000);
      const bucket = monthly.get(monthKey(date));
      const paid = inv.status === 'paid' && inv.amount_paid > 0;
      if (bucket) {
        if (paid) {
          bucket.revenue += inv.amount_paid;
          bucket.payments += 1;
          bucket.payers.add(customer);
          currencies.add(inv.currency.toUpperCase());
        } else if (inv.status === 'open' || inv.status === 'uncollectible') {
          bucket.failed += 1;
        }
      }
      return {
        id: inv.id,
        number: inv.number,
        date,
        userId: user?.id || null,
        name: user?.name || inv.customer_name || null,
        email: user?.email || inv.customer_email || null,
        domain: user?.teamMemberships?.[0]?.workspace?.domain || null,
        // subscription_create | subscription_cycle | subscription_update | manual
        reason: inv.billing_reason,
        isTrialStart: inv.billing_reason === 'subscription_create' && inv.total === 0,
        amount: inv.total / 100,
        amountPaid: inv.amount_paid / 100,
        currency: inv.currency.toUpperCase(),
        status: inv.status, // open | paid | uncollectible | void
        invoiceUrl: inv.hosted_invoice_url || null,
        customerId: customer || null,
      };
    });

    const months_ = [...monthly.values()].map(m => ({
      month: m.month,
      revenue: m.revenue / 100,
      payments: m.payments,
      payers: m.payers.size,
      failed: m.failed,
    }));
    const totalRevenue = months_.reduce((a, m) => a + m.revenue, 0);
    const totalPayments = months_.reduce((a, m) => a + m.payments, 0);

    res.json({
      months,
      currency: [...currencies][0] || 'USD',
      stripeMode: /^(sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY || '') ? 'live' : 'test',
      truncated: invoices.length >= MAX_INVOICES,
      totals: {
        revenue: Math.round(totalRevenue * 100) / 100,
        payments: totalPayments,
        thisMonth: months_[months_.length - 1]?.revenue || 0,
        average: totalPayments ? Math.round((totalRevenue / totalPayments) * 100) / 100 : 0,
      },
      monthly: months_,
      transactions,
    });
  } catch (err) {
    console.error('Error in getTransactions:', err);
    res.status(500).json({ error: 'Could not load transactions from Stripe' });
  }
};

// Gives (or takes away) free Pro access: full access without paying. `until`
// is an optional end date (YYYY-MM-DD or ISO); empty means no end date.
// It doesn't touch Stripe: a user who also pays keeps their subscription.
const setFreeAccess = async (req, res) => {
  try {
    const { enabled, until, note } = req.body || {};
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: '`enabled` must be true or false' });

    let freeAccessUntil = null;
    if (enabled && until) {
      // A bare date means "through the end of that day" (UTC).
      const d = /^\d{4}-\d{2}-\d{2}$/.test(until) ? new Date(`${until}T23:59:59.999Z`) : new Date(until);
      if (Number.isNaN(d.getTime())) return res.status(400).json({ error: 'Invalid end date' });
      if (d <= new Date()) return res.status(400).json({ error: 'End date must be in the future' });
      freeAccessUntil = d;
    }
    const cleanNote = enabled && typeof note === 'string' ? note.trim().slice(0, 255) || null : null;

    const target = await prisma.user.findUnique({ where: { id: req.params.id }, select: { id: true, role: true } });
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (target.role === 'ADMIN') return res.status(400).json({ error: 'Admins already have full access' });

    const user = await prisma.user.update({
      where: { id: target.id },
      data: { freeAccess: enabled, freeAccessUntil, freeAccessNote: cleanNote },
      select: { id: true, freeAccess: true, freeAccessUntil: true, freeAccessNote: true, stripeSubscriptionId: true, subscriptionStatus: true },
    });
    console.log(`Admin ${req.user.userId} ${enabled ? 'granted' : 'removed'} free access for user ${user.id}${freeAccessUntil ? ` until ${freeAccessUntil.toISOString()}` : ''}`);
    res.json({ user });
  } catch (err) {
    console.error('Error in setFreeAccess:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

module.exports = {
  getSubscriptions,
  setFreeAccess,
  getTransactions,
  getStats,
  sendNotification,
  getNotifications,
  getUsers,
  getBacklinks,
  updateUser,
  deleteUser,
  updateBacklink,
  deleteBacklink,
  triggerMatching,
  getSettings,
  updateSettings,
  getTickets,
  resolveTicket,
  getAllFeedback,
};
