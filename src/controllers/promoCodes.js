// Promo codes: discount codes clients type in on the Stripe card page.
//
// Stripe keeps them, as a coupon (the discount) plus a promotion code (the
// word typed in). Each code made here gets a coupon of its own. Checkout
// shows the "Add promotion code" box (allow_promotion_codes in billing.js).
const Stripe = require('stripe');
const stripe = require('../lib/stripe');

const toPromoCode = (p) => {
  const coupon = p.promotion?.coupon && typeof p.promotion.coupon !== 'string' ? p.promotion.coupon : null;
  return {
    id: p.id,
    code: p.code,
    active: p.active,
    percentOff: coupon?.percent_off ?? null,
    // Stripe amounts are in cents; the plan is priced in USD.
    amountOff: coupon?.amount_off != null ? coupon.amount_off / 100 : null,
    duration: coupon?.duration ?? null,
    months: coupon?.duration_in_months ?? null,
    timesRedeemed: p.times_redeemed,
    maxRedemptions: p.max_redemptions,
    expiresAt: p.expires_at ? new Date(p.expires_at * 1000) : null,
    firstTimeOnly: !!p.restrictions?.first_time_transaction,
    createdAt: new Date(p.created * 1000),
  };
};

// Stripe's own message for a request it turned down (e.g. a code that's
// already in use, or a restricted key without coupon rights) is the useful one.
const stripeRejection = (err) =>
  err instanceof Stripe.errors.StripeInvalidRequestError || err instanceof Stripe.errors.StripePermissionError
    ? err.message
    : null;

const intIn = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

// Checks and normalises the create form. Returns { error } or { value }.
const parsePromo = (body = {}) => {
  const code = String(body.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,40}$/.test(code)) {
    return { error: 'The code can only have letters, numbers, - and _ (3 to 40 characters).' };
  }
  const percentOff = body.percentOff === '' || body.percentOff == null ? null : Number(body.percentOff);
  const amountOff = body.amountOff === '' || body.amountOff == null ? null : Number(body.amountOff);
  if ((percentOff == null) === (amountOff == null)) {
    return { error: 'Give either a percentage or a dollar amount off.' };
  }
  if (percentOff != null && !intIn(percentOff, 1, 100)) return { error: 'Percentage off must be a whole number from 1 to 100.' };
  if (amountOff != null && !(amountOff >= 0.5 && amountOff <= 10000)) return { error: 'Amount off must be between $0.50 and $10,000.' };

  const duration = body.duration;
  if (!['once', 'repeating', 'forever'].includes(duration)) return { error: 'Choose how long the discount lasts.' };
  const months = duration === 'repeating' ? Number(body.months) : null;
  if (duration === 'repeating' && !intIn(months, 1, 36)) return { error: 'Months must be from 1 to 36.' };

  const maxRedemptions = body.maxRedemptions === '' || body.maxRedemptions == null ? null : Number(body.maxRedemptions);
  if (maxRedemptions != null && !intIn(maxRedemptions, 1, 1000000)) return { error: 'Max uses must be a whole number of at least 1.' };

  // "YYYY-MM-DD", usable through the end of that day (UTC).
  let expiresAt = null;
  if (body.expiresOn) {
    expiresAt = Date.parse(`${String(body.expiresOn).slice(0, 10)}T23:59:59Z`);
    if (Number.isNaN(expiresAt)) return { error: 'Invalid expiry date.' };
    if (expiresAt <= Date.now()) return { error: 'The expiry date must be in the future.' };
  }

  return { value: { code, percentOff, amountOff, duration, months, maxRedemptions, expiresAt, firstTimeOnly: !!body.firstTimeOnly } };
};

const listPromoCodes = async (req, res) => {
  try {
    const { data } = await stripe.promotionCodes.list({ limit: 100, expand: ['data.promotion.coupon'] });
    // A code whose coupon was deleted in Stripe can never be used again.
    const usable = data.filter((p) => {
      const coupon = p.promotion?.coupon;
      return !!coupon && (typeof coupon === 'string' || !coupon.deleted);
    });
    res.json({ promoCodes: usable.map(toPromoCode) });
  } catch (err) {
    const message = stripeRejection(err);
    if (message) return res.status(400).json({ error: message });
    console.error('Error in listPromoCodes:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

const createPromoCode = async (req, res) => {
  const parsed = parsePromo(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const { code, percentOff, amountOff, duration, months, maxRedemptions, expiresAt, firstTimeOnly } = parsed.value;

  let coupon;
  try {
    coupon = await stripe.coupons.create({
      name: code,
      ...(percentOff != null ? { percent_off: percentOff } : { amount_off: Math.round(amountOff * 100), currency: 'usd' }),
      duration,
      ...(duration === 'repeating' ? { duration_in_months: months } : {}),
    });
    const created = await stripe.promotionCodes.create({
      promotion: { type: 'coupon', coupon: coupon.id },
      code,
      ...(maxRedemptions ? { max_redemptions: maxRedemptions } : {}),
      ...(expiresAt ? { expires_at: Math.floor(expiresAt / 1000) } : {}),
      ...(firstTimeOnly ? { restrictions: { first_time_transaction: true } } : {}),
      expand: ['promotion.coupon'],
    });
    res.status(201).json({ promoCode: toPromoCode(created) });
  } catch (err) {
    // No code without its coupon, and no coupon left over without a code.
    if (coupon) await stripe.coupons.del(coupon.id).catch(() => {});
    const message = stripeRejection(err);
    if (message) return res.status(400).json({ error: message });
    console.error('Error in createPromoCode:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

// Turns a code off (it stops working at checkout; subscriptions already
// using it keep their discount) or back on.
const setPromoCodeActive = async (req, res) => {
  const id = String(req.params.id);
  if (!/^promo_[A-Za-z0-9]+$/.test(id)) return res.status(404).json({ error: 'Promo code not found' });
  if (typeof req.body?.active !== 'boolean') return res.status(400).json({ error: 'active must be true or false' });
  try {
    const updated = await stripe.promotionCodes.update(id, { active: req.body.active, expand: ['promotion.coupon'] });
    res.json({ promoCode: toPromoCode(updated) });
  } catch (err) {
    const message = stripeRejection(err);
    if (message) return res.status(400).json({ error: message });
    console.error('Error in setPromoCodeActive:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

module.exports = { listPromoCodes, createPromoCode, setPromoCodeActive };
