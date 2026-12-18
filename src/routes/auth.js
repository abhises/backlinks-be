const express = require('express');
const authMiddleware = require('../middleware/auth');
const authController = require('../controllers/auth');
const { authLimiter, authIpLimiter } = require('../middleware/rateLimiter');
const validate = require('../middleware/validate');
const {
  registerValidator,
  loginValidator,
  googleValidator,
  setPasswordValidator,
  forgotPasswordValidator,
  resetPasswordValidator,
  updateLanguageValidator
} = require('../validators/authValidator');

const router = express.Router();

router.post('/register', authIpLimiter, authLimiter, registerValidator, validate, authController.register);
router.post('/login', authIpLimiter, authLimiter, loginValidator, validate, authController.login);
router.post('/google', authIpLimiter, googleValidator, validate, authController.google);
router.post('/forgot-password', authIpLimiter, authLimiter, forgotPasswordValidator, validate, authController.forgotPassword);
router.post('/set-password', authMiddleware, setPasswordValidator, validate, authController.setPassword);
router.post('/reset-password', authIpLimiter, authLimiter, resetPasswordValidator, validate, authController.resetPassword);
router.post('/logout', authController.logout);
router.get('/me', authMiddleware, authController.getMe);
router.patch('/profile', authMiddleware, authController.updateProfile);
router.patch('/language', authMiddleware, updateLanguageValidator, validate, authController.updateLanguage);

module.exports = router;
