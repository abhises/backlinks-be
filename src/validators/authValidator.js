const { body } = require('express-validator');

const registerValidator = [
  body('email').isEmail().withMessage('Valid email is required').normalizeEmail(),
  // Optional: signing up with only an email goes straight to the card step
  // and the password is chosen afterwards (POST /api/auth/set-password).
  body('password').optional().isLength({ min: 6 }).withMessage('Password must be at least 6 characters'),
  body('name').optional().isString().trim()
];

const loginValidator = [
  body('email').isEmail().withMessage('Valid email is required').normalizeEmail(),
  body('password').notEmpty().withMessage('Password is required'),
  body('language').optional().isString().trim()
];

const googleValidator = [
  body('credential').optional().isString(),
  body('accessToken').optional().isString(),
  body().custom((b) => !!(b && (b.credential || b.accessToken))).withMessage('Google credential is required'),
  body('language').optional().isString().trim()
];

const setPasswordValidator = [
  body('password').isLength({ min: 6 }).withMessage('Password must be at least 6 characters'),
];

const forgotPasswordValidator = [
  body('email').isEmail().withMessage('Valid email is required').normalizeEmail()
];

const resetPasswordValidator = [
  body('token').notEmpty().withMessage('Token is required'),
  body('newPassword').isLength({ min: 6 }).withMessage('Password must be at least 6 characters')
];

const updateLanguageValidator = [
  body('language').isIn(['en', 'fi', 'nl']).withMessage('Valid language (en, fi, nl) is required')
];

module.exports = {
  registerValidator,
  loginValidator,
  googleValidator,
  setPasswordValidator,
  forgotPasswordValidator,
  resetPasswordValidator,
  updateLanguageValidator
};
