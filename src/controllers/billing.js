const stripe = require('../lib/stripe');
const prisma = require('../lib/prisma');
const wsManager = require('../lib/ws');
const { sendSubscriptionActiveEmail } = require('../lib/email');
const { isBetaMode } = require('../lib/platformMode');
const { hasFreeAccess } = require('../lib/access');
const { notifyAdminsCardAdded } = require('../lib/adminAlerts');

const getUserWorkspace = async (userId) => {
  const member = await prisma.teamMember.findFirst({ where: { userId }, select: { workspaceId: true } });
  return member?.workspaceId || null;
};

const PRICE_ID = process.env.STRIPE_PRICE_ID;
// Free trial length. The trial runs inside Stripe and starts when the user
// adds a card at Checkout; they are first charged when it ends.
const TRIAL_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

// A user who never had a trial (new signups have trialEndsAt = null) and has
// no subscription gets the Stripe trial at Checkout. trialEndsAt is set once
// the trial starts, so a trial is only ever given once.
const isEligibleForCardTrial = (user) => !user.trialEndsAt && !user.stripeSubscriptionId;
const DEFAULT_FRONTEND_URL = process.env.FRONTEND_URL
  ? process.env.FRONTEND_URL.split(',')[0].trim().replace(/\/$/, '')
  : 'http://localhost:3000';
const ALLOWED_FRONTEND_URLS = process.env.FRONTEND_URL
  ? process.env.FRONTEND_URL.split(',').map(url => url.trim().replace(/\/$/, ''))
  : [DEFAULT_FRONTEND_URL];

// Stripe must redirect back to the same origin the user checked out from,
// or their session cookie won't be visible on the domain they land on.
const getReturnUrl = (req) => {
  const origin = req.headers.origin ? req.headers.origin.replace(/\/$/, '') : null;
  return origin && ALLOWED_FRONTEND_URLS.includes(origin) ? origin : DEFAULT_FRONTEND_URL;
};

// Stripe subscription statuses -> our simplified enum
const mapStripeStatus = (stripeStatus) => {
  if (stripeStatus === 'trialing' || stripeStatus === 'active') return 'ACTIVE';
  if (stripeStatus === 'past_due') return 'PAST_DUE';
  if (['canceled', 'unpaid', 'incomplete_expired'].includes(stripeStatus)) return 'CANCELED';
  return 'TRIALING';
};

const isMissing = (err) => err && err.code === 'resource_missing';

// A user's stored Stripe customer/subscription can belong to a different Stripe
// account (e.g. after switching test -> live keys or changing accounts). When
// Stripe says it doesn't exist, drop the stale link so the user can subscribe
// fresh instead of every billing call failing.
const resetStaleStripeLink = async (userId) => {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { trialEndsAt: true } });
  const trialActive = user?.trialEndsAt && user.trialEndsAt > new Date();
  await prisma.user.update({
    where: { id: userId },
    data: {
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      subscriptionStatus: trialActive ? 'TRIALING' : 'EXPIRED',
      subscriptionBonusDays: 0,
    },
  });
  console.warn(`Reset stale Stripe link for user ${userId} (customer/subscription not found in current Stripe account)`);
};

// Returns the user's customer id if it exists in the current Stripe account,
// otherwise resets the stale link and returns null.
const verifyCustomer = async (user) => {
  if (!user.stripeCustomerId) return null;
  try {
    const customer = await stripe.customers.retrieve(user.stripeCustomerId);
    if (!customer.deleted) return customer.id;
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
  await resetStaleStripeLink(user.id);
  return null;
};

// Links a completed Checkout session to its user: saves the subscription,
// starts the Stripe trial (or Pro), and notifies them. Called from both the
// webhook and the checkout return endpoint; running it twice is harmless
// (the welcome notification/email only goes out the first time).
const applyCheckoutSession = async (session) => {
  if (session.mode !== 'subscription' || session.status !== 'complete') return null;
  const userId = session.client_reference_id || session.metadata?.userId;
  const subscriptionId = session.subscription;
  const customerId = session.customer;
  if (!userId || !subscriptionId) return null;

  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const newStatus = mapStripeStatus(subscription.status);

  const existingUser = await prisma.user.findUnique({
    where: { id: userId },
    select: { trialEndsAt: true, email: true, name: true, language: true },
  });
  if (!existingUser) return null;

  // Leftover days of an old no-card trial become bonus days. A Stripe trial
  // instead records its end as trialEndsAt, which marks the trial as used.
  const stripeTrialEnd = subscription.trial_end ? new Date(subscription.trial_end * 1000) : null;
  const trialDaysLeft = !stripeTrialEnd && existingUser.trialEndsAt && existingUser.trialEndsAt > new Date()
    ? Math.ceil((existingUser.trialEndsAt.getTime() - Date.now()) / DAY_MS)
    : 0;

  // Only the first caller (webhook or return page) links the subscription;
  // the conditional update makes that atomic so the welcome goes out once.
  const { count } = await prisma.user.updateMany({
    where: { id: userId, OR: [{ stripeSubscriptionId: null }, { stripeSubscriptionId: { not: subscriptionId } }] },
    data: {
      stripeCustomerId: customerId,
      stripeSubscriptionId: subscriptionId,
      subscriptionStatus: newStatus,
      subscriptionBonusDays: trialDaysLeft,
      ...(stripeTrialEnd ? { trialEndsAt: stripeTrialEnd } : {}),
    },
  });
  const alreadyApplied = count === 0;
  if (alreadyApplied) {
    await prisma.user.update({ where: { id: userId }, data: { subscriptionStatus: newStatus } });
  }

  // First time this subscription is linked = the client just added a card.
  if (!alreadyApplied) {
    notifyAdminsCardAdded(
      { id: userId, name: existingUser.name, email: existingUser.email },
      { trialEndsAt: stripeTrialEnd, status: newStatus },
    );
  }

  if (newStatus === 'ACTIVE' && !alreadyApplied) {
    const workspaceId = await getUserWorkspace(userId);
    if (workspaceId) {
      await wsManager.sendNotification(workspaceId, {
        type: 'subscription_active',
        title: 'Welcome to SERPsupport Pro',
        body: 'Your subscription is active. You now have full access to SERPsupport.',
        link: '/billing',
      });
    }
    if (existingUser.email) {
      sendSubscriptionActiveEmail(existingUser.email, existingUser.name, existingUser.language)
        .catch(err => console.error('Non-fatal: Error sending subscription active email:', err.message || err));
    }
  }
  return userId;
};

const getStatus = async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.userId },
      select: { subscriptionStatus: true, trialEndsAt: true, stripeSubscriptionId: true, stripeCustomerId: true, subscriptionBonusDays: true, freeAccess: true, freeAccessUntil: true },
    });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const betaMode = await isBetaMode();
    const now = new Date();
    // A no-card trial: only accounts created before the card requirement have
    // one (TRIALING with a trialEndsAt and no subscription).
    let isTrialActive = user.subscriptionStatus === 'TRIALING' && !!user.trialEndsAt && user.trialEndsAt > now;
    // Free Pro access given by an admin: no card or payment needed.
    const isFreeAccess = hasFreeAccess(user, now);
    const hasAccess = betaMode || user.subscriptionStatus === 'ACTIVE' || isTrialActive || isFreeAccess;
    let trialDaysLeft = isTrialActive
      ? Math.max(0, Math.ceil((user.trialEndsAt.getTime() - now.getTime()) / DAY_MS))
      : 0;
    const isSubscribed = !!user.stripeSubscriptionId && user.subscriptionStatus === 'ACTIVE';
    // Signed up but hasn't added a card yet: the account stays locked until
    // they start the free trial through Checkout.
    const needsCard = !betaMode && !hasAccess && isEligibleForCardTrial(user);
    let isCardTrial = false;

    let renewalDate = null;
    let daysUntilRenewal = 0;
    let cancelAtPeriodEnd = false;
    if (isSubscribed) {
      try {
        const subscription = await stripe.subscriptions.retrieve(user.stripeSubscriptionId);
        const periodEndItem = subscription.items?.data?.[0];
        const periodEnd = subscription.current_period_end || periodEndItem?.current_period_end;
        const periodStart = subscription.current_period_start || periodEndItem?.current_period_start;
        if (periodEnd) {
          renewalDate = new Date(periodEnd * 1000);
          daysUntilRenewal = Math.max(0, Math.ceil((renewalDate.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)));

          // Any leftover trial days at subscribe time are honored as bonus days
          // on top of the first billing period only — Stripe's own charge/renewal
          // dates are untouched, this only affects what we display.
          const isFirstPeriod = subscription.start_date && periodStart
            && Math.abs(periodStart - subscription.start_date) < 60;
          if (isFirstPeriod && user.subscriptionBonusDays) {
            renewalDate = new Date(renewalDate.getTime() + user.subscriptionBonusDays * 24 * 60 * 60 * 1000);
            daysUntilRenewal += user.subscriptionBonusDays;
          }
        }
        // Stripe uses cancel_at_period_end for normal billing-cycle cancellations,
        // but a separate cancel_at timestamp when cancelling during an active trial.
        cancelAtPeriodEnd = !!subscription.cancel_at_period_end || !!subscription.cancel_at;

        // In the Stripe free trial: the "renewal" is the first charge.
        if (subscription.status === 'trialing' && subscription.trial_end) {
          isCardTrial = true;
          isTrialActive = true;
          renewalDate = new Date(subscription.trial_end * 1000);
          daysUntilRenewal = Math.max(0, Math.ceil((renewalDate.getTime() - now.getTime()) / DAY_MS));
          trialDaysLeft = daysUntilRenewal;
        }
      } catch (err) {
        if (isMissing(err)) {
          await resetStaleStripeLink(req.user.userId);
          return getStatus(req, res);
        }
        console.error('Failed to retrieve Stripe subscription for renewal info:', err.message);
      }
    }

    res.json({
      subscriptionStatus: user.subscriptionStatus,
      trialEndsAt: user.trialEndsAt,
      isTrialActive,
      trialDaysLeft,
      hasAccess,
      isSubscribed,
      renewalDate,
      daysUntilRenewal,
      cancelAtPeriodEnd,
      needsCard,
      isCardTrial,
      isFreeAccess,
      freeAccessUntil: isFreeAccess ? user.freeAccessUntil : null,
      freeAccessDaysLeft: isFreeAccess && user.freeAccessUntil
        ? Math.max(0, Math.ceil((user.freeAccessUntil.getTime() - now.getTime()) / DAY_MS))
        : null,
      trialDays: TRIAL_DAYS,
      stripeCustomerId: user.stripeCustomerId,
      platformMode: betaMode ? 'BETA' : 'PAID',
    });
  } catch (err) {
    console.error('Error in getStatus:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

const createCheckoutSession = async (req, res) => {
  try {
    let user = await prisma.user.findUnique({ where: { id: req.user.userId } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (user.stripeCustomerId && !(await verifyCustomer(user))) {
      user = await prisma.user.findUnique({ where: { id: user.id } });
    }

    if (user.subscriptionStatus === 'ACTIVE' && user.stripeSubscriptionId) {
      return res.status(400).json({ error: 'You already have an active subscription' });
    }

    let customerId = user.stripeCustomerId;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        name: user.name,
        metadata: { userId: user.id },
      });
      customerId = customer.id;
      await prisma.user.update({ where: { id: user.id }, data: { stripeCustomerId: customerId } });
    }

    // New users start their free trial here: the card is saved now and first
    // charged after TRIAL_DAYS. Anyone who already had a trial (including the
    // older no-card trial) pays straight away.
    const trial = isEligibleForCardTrial(user);
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      client_reference_id: user.id,
      line_items: [{ price: PRICE_ID, quantity: 1 }],
      // Always collect a card, even though the trial's first invoice is $0.
      payment_method_collection: 'always',
      // Shows "Add promotion code" on the card page, for codes made in
      // Admin → Promo codes (see controllers/promoCodes.js).
      allow_promotion_codes: true,
      subscription_data: {
        ...(trial ? { trial_period_days: TRIAL_DAYS } : {}),
        metadata: { userId: user.id },
      },
      success_url: `${getReturnUrl(req)}/${trial ? 'start-trial' : 'billing'}?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${getReturnUrl(req)}/${trial ? 'start-trial' : 'billing'}?checkout=cancelled`,
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error('Error in createCheckoutSession:', err);
    res.status(500).json({ error: 'Server error creating checkout session' });
  }
};

// Stripe redirects back to /start-trial or /billing with the session id. This
// applies the session right away so access unlocks without waiting for the
// webhook (which still arrives and does the same work).
const confirmCheckout = async (req, res) => {
  try {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : '';
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return res.status(400).json({ error: 'Invalid session' });

    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const owner = session.client_reference_id || session.metadata?.userId;
    if (owner !== req.user.userId) return res.status(403).json({ error: 'Not your checkout session' });
    if (session.status !== 'complete') return res.status(409).json({ error: 'Checkout is not complete' });

    await applyCheckoutSession(session);
    res.json({ ok: true });
  } catch (err) {
    if (isMissing(err)) return res.status(404).json({ error: 'Checkout session not found' });
    console.error('Error in confirmCheckout:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

const createPortalSession = async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.userId } });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (!user.stripeCustomerId || !(await verifyCustomer(user))) {
      return res.status(400).json({ error: 'No billing account found. Subscribe first.' });
    }

    const portalSession = await stripe.billingPortal.sessions.create({
      customer: user.stripeCustomerId,
      return_url: `${getReturnUrl(req)}/settings#billing`,
    });

    res.json({ url: portalSession.url });
  } catch (err) {
    console.error('Error in createPortalSession:', err);
    res.status(500).json({ error: 'Server error creating billing portal session' });
  }
};

const getInvoices = async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.userId },
      select: { stripeCustomerId: true },
    });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (!user.stripeCustomerId) return res.json({ invoices: [] });

    const result = await stripe.invoices.list({ customer: user.stripeCustomerId, limit: 12 });
    const invoices = result.data.map((inv) => ({
      id: inv.id,
      number: inv.number,
      status: inv.status, // draft | open | paid | uncollectible | void
      amountPaid: inv.amount_paid,
      amountDue: inv.amount_due,
      currency: inv.currency,
      created: inv.created * 1000,
      hostedInvoiceUrl: inv.hosted_invoice_url,
      invoicePdf: inv.invoice_pdf,
    }));

    res.json({ invoices });
  } catch (err) {
    if (isMissing(err)) {
      await resetStaleStripeLink(req.user.userId);
      return res.json({ invoices: [] });
    }
    console.error('Error in getInvoices:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

const webhook = async (req, res) => {
  const signature = req.headers['stripe-signature'];
  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, signature, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        await applyCheckoutSession(event.data.object);
        break;
      }
      case 'customer.subscription.updated': {
        const subscription = event.data.object;
        await prisma.user.updateMany({
          where: { stripeCustomerId: subscription.customer },
          data: {
            stripeSubscriptionId: subscription.id,
            subscriptionStatus: mapStripeStatus(subscription.status),
          },
        });
        break;
      }
      case 'customer.subscription.deleted': {
        const subscription = event.data.object;
        const affectedUsers = await prisma.user.findMany({
          where: { stripeCustomerId: subscription.customer },
          select: { id: true, trialEndsAt: true },
        });

        const now = new Date();
        for (const affectedUser of affectedUsers) {
          // If they still had old no-card trial days left when they subscribed,
          // give those back. A cancelled Stripe trial never paid, so it ends.
          const revertToTrial = !subscription.trial_end && affectedUser.trialEndsAt && affectedUser.trialEndsAt > now;

          await prisma.user.update({
            where: { id: affectedUser.id },
            data: {
              stripeSubscriptionId: null,
              subscriptionStatus: revertToTrial ? 'TRIALING' : 'CANCELED',
            },
          });

          const workspaceId = await getUserWorkspace(affectedUser.id);
          if (workspaceId) {
            await wsManager.sendNotification(workspaceId, {
              type: 'subscription_canceled',
              title: 'Subscription canceled',
              body: revertToTrial
                ? 'Your SERPsupport Pro subscription has ended. You still have free trial days left.'
                : 'Your SERPsupport Pro subscription has ended. Subscribe again anytime to regain access.',
              link: '/billing',
            });
          }
        }
        break;
      }
      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        if (invoice.customer) {
          await prisma.user.updateMany({
            where: { stripeCustomerId: invoice.customer },
            data: { subscriptionStatus: 'PAST_DUE' },
          });
        }
        break;
      }
      default:
        break;
    }
    res.json({ received: true });
  } catch (err) {
    console.error('Error handling webhook event:', err);
    res.status(500).json({ error: 'Webhook handler error' });
  }
};

module.exports = { getStatus, createCheckoutSession, confirmCheckout, createPortalSession, getInvoices, webhook };
