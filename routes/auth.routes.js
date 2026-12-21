const express = require('express');
const {
  signup,
  verifyOtp,
  resendOtp,
  login,
  googleAuth,
  forgotPassword,
  resetPassword,
  logout,
  getMe,
  getCsrfToken,
} = require('../controllers/auth.controller');
const { protect } = require('../middlewares/auth.middleware');
const { authLimiter, otpLimiter } = require('../middlewares/rateLimit.middleware');
const { validate } = require('../middlewares/validate.middleware');
const {
  signupSchema,
  verifyOtpSchema,
  contactOnlySchema,
  loginSchema,
  googleAuthSchema,
  resetPasswordSchema,
} = require('../validators/schemas');

const router = express.Router();

router.post('/signup', otpLimiter, validate({ body: signupSchema }), signup);
router.post('/verify-otp', otpLimiter, validate({ body: verifyOtpSchema }), verifyOtp);
router.post('/resend-otp', otpLimiter, validate({ body: contactOnlySchema }), resendOtp);
router.post('/forgot-password', otpLimiter, validate({ body: contactOnlySchema }), forgotPassword);
router.post('/reset-password', otpLimiter, validate({ body: resetPasswordSchema }), resetPassword);

router.post('/login', authLimiter, validate({ body: loginSchema }), login);
router.post('/google', authLimiter, validate({ body: googleAuthSchema }), googleAuth);

router.get('/csrf-token', getCsrfToken);
router.post('/logout', logout);
router.get('/me', protect, getMe);

module.exports = router;
