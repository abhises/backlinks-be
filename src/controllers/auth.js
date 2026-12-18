const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { sendWelcomeEmail, sendPasswordResetEmail, sendSetPasswordEmail, getFrontendUrl } = require('../lib/email');
const { notifyAdminsNewClient, notifyAdminsLoginWithoutCard } = require('../lib/adminAlerts');

// OAuth client ID(s) the frontend's Google sign-in uses (public values, not secrets).
// Override with GOOGLE_CLIENT_ID (comma-separated for several).
const signSession = (user) => jwt.sign(
  { userId: user.id, email: user.email, name: user.name, role: user.role, language: user.language || 'en', tv: user.tokenVersion || 0 },
  process.env.JWT_SECRET,
  { expiresIn: '7d' }
);

const GOOGLE_CLIENT_IDS = (process.env.GOOGLE_CLIENT_ID || '94623114643-08rm7a6rs2c0cmkpodtmk1o68tookuig.apps.googleusercontent.com')
  .split(',').map(s => s.trim()).filter(Boolean);

const getLanguageFromReq = (req) => {
  if (req.body && req.body.language) {
    const lang = String(req.body.language).toLowerCase().trim();
    if (['nl', 'fi', 'en'].includes(lang)) return lang;
  }
  const originOrReferer = req.headers.origin || req.headers.referer || '';
  if (/https?:\/\/fi\./i.test(originOrReferer) || /fi\.localhost/i.test(originOrReferer)) {
    return 'fi';
  }
  if (/https?:\/\/nl\./i.test(originOrReferer) || /nl\.localhost/i.test(originOrReferer)) {
    return 'nl';
  }
  return 'en';
};

const checkDomainMatch = (user, req) => {
  if (!user || user.role === 'ADMIN') return null;
  const requestLang = getLanguageFromReq(req);
  const userLang = user.language || 'en';
  if (userLang !== requestLang) {
    const originOrReferer = req.headers.origin || req.headers.referer || '';
    const isLocal = /localhost/i.test(originOrReferer) || /127\.0\.0\.1/.test(originOrReferer);
    
    let targetDomain = '';
    if (isLocal) {
      if (userLang === 'nl') targetDomain = 'http://nl.localhost:3000/auth?mode=login';
      else if (userLang === 'fi') targetDomain = 'http://fi.localhost:3000/auth?mode=login';
      else targetDomain = 'http://localhost:3000/auth?mode=login';
    } else {
      if (userLang === 'nl') targetDomain = 'https://nl.serpsupport.com/auth?mode=login';
      else if (userLang === 'fi') targetDomain = 'https://fi.serpsupport.com/auth?mode=login';
      else targetDomain = 'https://serpsupport.com/auth?mode=login';
    }

    return {
      error: `Your account belongs to the ${userLang.toUpperCase()} domain (${targetDomain}). You can only log in on your registered language domain.`,
      requiredLanguage: userLang,
      targetDomain,
    };
  }
  return null;
};

const register = async (req, res) => {
  let { name, email, password } = req.body;
  if (!email) {
    return res.status(400).json({ error: 'Email is required' });
  }
  // No password = email-only signup: they go straight to the card step and
  // choose a password afterwards (also emailed a link, in case they leave).
  const emailOnly = !password;
  email = email.toLowerCase().trim();
  if (!name || !name.trim()) {
    name = email.split('@')[0];
  }

  try {
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) return res.status(409).json({ error: 'Email address already exists' });

    const language = getLanguageFromReq(req);
    const hashedPassword = emailOnly ? null : await bcrypt.hash(password, 12);
    const setPasswordToken = emailOnly ? crypto.randomBytes(32).toString('hex') : null;
    // No free trial yet: it starts when the user adds a card through Stripe
    // Checkout (see controllers/billing.js). Until then the account is locked.
    const user = await prisma.user.create({
      data: {
        name, email, hashedPassword, language, trialEndsAt: null, subscriptionStatus: 'TRIALING',
        ...(emailOnly ? {
          passwordSetupPending: true,
          resetToken: setPasswordToken,
          resetTokenExpiry: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        } : {}),
      },
    });
    if (emailOnly) {
      const link = `${getFrontendUrl(language)}/reset-password?token=${setPasswordToken}&setup=1`;
      sendSetPasswordEmail(user.email, user.name, link, language)
        .catch(err => console.error('Non-fatal: Error sending set password email:', err.message || err));
    }

    // Send welcome email asynchronously without blocking registration
    sendWelcomeEmail(user.email, user.name, language).catch(err => console.error('Non-fatal: Error sending welcome email:', err.message || err));
    notifyAdminsNewClient(user, 'email');

    const token = signSession(user);

    res.status(201).cookie('token', token, {
      expires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      httpOnly: true,
      secure: true,
      sameSite: 'lax'
    }).json({
      user: { id: user.id, name: user.name, email: user.email, role: user.role, language: user.language, passwordSetupPending: user.passwordSetupPending },
    });
  } catch (err) {
    console.error(err);
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'Email address already exists' });
    }
    res.status(500).json({ error: 'Server error' });
  }
};

const login = async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  try {
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) return res.status(401).json({ error: 'Invalid credentials' });

    if (!user.hashedPassword) {
      return res.status(401).json({
        error: user.passwordSetupPending
          ? "You haven't chosen a password yet. Use the link we emailed you, or click 'Forgot password' to get a new one."
          : 'This account was registered using Google. Please sign in with Google.'
      });
    }

    const valid = await bcrypt.compare(password, user.hashedPassword);
    if (!valid) return res.status(401).json({ error: 'Invalid credentials' });

    const domainMismatch = checkDomainMatch(user, req);
    if (domainMismatch) return res.status(403).json(domainMismatch);

    notifyAdminsLoginWithoutCard(user, 'email');

    const token = signSession(user);

    res.cookie('token', token, {
      expires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      httpOnly: true,
      secure: true,
      sameSite: 'lax'
    }).json({
      user: { id: user.id, name: user.name, email: user.email, role: user.role, language: user.language || 'en' },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

// Verifies a Google sign-in and returns { email, name }, or null if invalid.
// Accepts either an ID token (`credential`, from the rendered Google button)
// or an OAuth access token (`accessToken`, from a custom "Continue with
// Google" button using the token client). Both must be issued to OUR client.
const verifyGoogleSignIn = async ({ credential, accessToken }) => {
  if (credential) {
    const response = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(String(credential))}`);
    if (!response.ok) return { error: 'Invalid Google credential' };
    const payload = await response.json();
    // Without the aud check a token the user gave any other Google-login site
    // could be replayed here.
    if (!GOOGLE_CLIENT_IDS.includes(payload.aud)) return { error: 'Invalid Google credential' };
    if (!['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss)) return { error: 'Invalid Google credential' };
    if (payload.email_verified !== 'true' && payload.email_verified !== true) return { error: 'Google email is not verified' };
    return { email: payload.email, name: payload.name };
  }

  const tokenRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(String(accessToken))}`);
  if (!tokenRes.ok) return { error: 'Invalid Google credential' };
  const info = await tokenRes.json();
  if (!GOOGLE_CLIENT_IDS.includes(info.aud) && !GOOGLE_CLIENT_IDS.includes(info.azp)) return { error: 'Invalid Google credential' };
  if (!(Number(info.expires_in) > 0)) return { error: 'Invalid Google credential' };
  const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!userRes.ok) return { error: 'Invalid Google credential' };
  const profile = await userRes.json();
  if (!profile.email || (info.email && info.email !== profile.email)) return { error: 'Invalid Google credential' };
  if (profile.email_verified !== true && profile.email_verified !== 'true') return { error: 'Google email is not verified' };
  return { email: profile.email, name: profile.name };
};

const google = async (req, res) => {
  const { credential, accessToken } = req.body;
  const isStr = (v) => typeof v === 'string' && v.length > 0 && v.length <= 4096;
  if (!isStr(credential) && !isStr(accessToken)) {
    return res.status(400).json({ error: 'Google credential is required' });
  }

  try {
    const payload = await verifyGoogleSignIn(isStr(credential) ? { credential } : { accessToken });
    if (payload.error) return res.status(400).json({ error: payload.error });

    const { email, name } = payload;

    // Check if user already exists
    let user = await prisma.user.findUnique({ where: { email } });

    if (user) {
      const domainMismatch = checkDomainMatch(user, req);
      if (domainMismatch) return res.status(403).json(domainMismatch);
      notifyAdminsLoginWithoutCard(user, 'google');
    } else {
      const language = getLanguageFromReq(req);
      // Create a user without a password
      // The free trial starts only once a card is added via Stripe Checkout.
      user = await prisma.user.create({
        data: {
          name: name || email.split('@')[0],
          email,
          hashedPassword: null,
          language,
          trialEndsAt: null,
          subscriptionStatus: 'TRIALING',
        },
      });

      // Send welcome email asynchronously without blocking registration
      sendWelcomeEmail(user.email, user.name, language).catch(err => console.error('Non-fatal: Error sending welcome email:', err.message || err));
      notifyAdminsNewClient(user, 'google');
    }

    // Generate JWT token
    const token = signSession(user);

    res.cookie('token', token, {
      expires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      httpOnly: true,
      secure: true,
      sameSite: 'lax'
    }).json({
      user: { id: user.id, name: user.name, email: user.email, role: user.role, language: user.language || 'en' },
    });
  } catch (err) {
    console.error('Google Auth Error:', err);
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'Email address already exists' });
    }
    res.status(500).json({ error: 'Server error during Google authentication' });
  }
};

const getMe = async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.userId },
      select: { id: true, name: true, email: true, role: true, language: true, createdAt: true, passwordSetupPending: true },
    });
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Check if onboarding is done
    const workspace = await prisma.teamMember.findFirst({
      where: { userId: user.id },
      include: { workspace: true },
    });

    res.json({ user, workspace: workspace?.workspace || null });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
};

const forgotPassword = async (req, res) => {
  const { email } = req.body;
  if (!email) {
    return res.status(400).json({ error: 'Email is required' });
  }

  try {
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      return res.json({ message: 'If an account exists, a reset link has been sent.' });
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenExpiry = new Date(Date.now() + 3600000); // 1 hour from now

    await prisma.user.update({
      where: { id: user.id },
      data: { resetToken, resetTokenExpiry },
    });

    const langDomains = {
      en: 'https://www.serpsupport.com',
      fi: 'https://fi.serpsupport.com',
      nl: 'https://nl.serpsupport.com',
    };
    const userLangForReset = user.language || 'en';
    const frontendUrl = process.env.NODE_ENV === 'production'
      ? (langDomains[userLangForReset] || langDomains.en)
      : (process.env.FRONTEND_URL ? process.env.FRONTEND_URL.split(',')[0].trim().replace(/\/$/, '') : 'http://localhost:3000');

    const resetLink = `${frontendUrl}/reset-password?token=${resetToken}`;

    sendPasswordResetEmail(user.email, user.name, resetLink, userLangForReset).catch(err => console.error('Non-fatal: Error sending password reset email:', err.message || err));

    res.json({ message: 'If an account exists, a reset link has been sent.' });
  } catch (err) {
    console.error('Error in forgotPassword:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

// Email-only signups choose their password here, while logged in, right
// after adding their card. Only works while the password is still pending.
const setPassword = async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.userId } });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (!user.passwordSetupPending) {
      return res.status(400).json({ error: 'Your password is already set. Use Settings to change it.' });
    }
    const hashedPassword = await bcrypt.hash(String(req.body.password), 12);
    await prisma.user.update({
      where: { id: user.id },
      data: { hashedPassword, passwordSetupPending: false, resetToken: null, resetTokenExpiry: null },
    });
    res.json({ success: true });
  } catch (err) {
    console.error('Error in setPassword:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

const resetPassword = async (req, res) => {
  const { token, newPassword } = req.body;
  if (!token || !newPassword) {
    return res.status(400).json({ error: 'Token and new password are required' });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  try {
    const user = await prisma.user.findFirst({
      where: {
        resetToken: token,
        resetTokenExpiry: { gt: new Date() },
      },
    });

    if (!user) {
      return res.status(400).json({ error: 'Invalid or expired password reset link' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);

    await prisma.user.update({
      where: { id: user.id },
      data: {
        hashedPassword,
        passwordSetupPending: false,
        resetToken: null,
        resetTokenExpiry: null,
        tokenVersion: { increment: 1 }, // sign out every existing session
      },
    });

    res.json({ message: 'Password has been reset successfully' });
  } catch (err) {
    console.error('Error in resetPassword:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

// The person's own name (Settings → Website profile / Account).
const updateProfile = async (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name || name.length > 100) return res.status(400).json({ error: 'Name must be 1 to 100 characters' });
  try {
    const user = await prisma.user.update({
      where: { id: req.user.userId },
      data: { name },
      select: { id: true, name: true, email: true, role: true, language: true, passwordSetupPending: true },
    });
    res.json({ user });
  } catch (err) {
    console.error('Error in updateProfile:', err);
    res.status(500).json({ error: 'Server error' });
  }
};

const updateLanguage = async (req, res) => {
  const { language } = req.body;
  if (!language || !['en', 'fi', 'nl'].includes(String(language).toLowerCase().trim())) {
    return res.status(400).json({ error: 'Valid language (en, fi, nl) is required' });
  }

  try {
    const cleanLang = String(language).toLowerCase().trim();
    const user = await prisma.user.update({
      where: { id: req.user.userId },
      data: { language: cleanLang },
    });

    const token = signSession(user);

    res.cookie('token', token, {
      expires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      httpOnly: true,
      secure: true,
      sameSite: 'lax'
    }).json({
      user: { id: user.id, name: user.name, email: user.email, role: user.role, language: user.language || 'en' },
    });
  } catch (err) {
    console.error('Error in updateLanguage:', err);
    res.status(500).json({ error: 'Server error updating language' });
  }
};

const logout = async (req, res) => {
  // Revoke the session server-side too (this signs the user out on all devices),
  // so a copied token stops working instead of living out its 7 days.
  const token = req.cookies && req.cookies.token;
  if (token && token !== 'none') {
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      await prisma.user.updateMany({
        where: { id: decoded.userId, tokenVersion: decoded.tv || 0 },
        data: { tokenVersion: { increment: 1 } },
      });
    } catch { /* expired/invalid token: nothing to revoke */ }
  }
  res.cookie('token', 'none', {
    expires: new Date(Date.now() + 10 * 1000),
    httpOnly: true,
    secure: true,
    sameSite: 'lax'
  });
  res.status(200).json({ success: true, message: 'User logged out successfully' });
};

module.exports = {
  register,
  login,
  google,
  getMe,
  forgotPassword,
  resetPassword,
  setPassword,
  updateProfile,
  updateLanguage,
  logout
};
