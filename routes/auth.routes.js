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
} = require('../controllers/auth.controller');
const { protect } = require('../middlewares/auth.middleware');
const { authLimiter, otpLimiter } = require('../middlewares/rateLimit.middleware');

const router = express.Router();

router.post('/signup', otpLimiter, signup);
router.post('/verify-otp', otpLimiter, verifyOtp);
router.post('/resend-otp', otpLimiter, resendOtp);
router.post('/forgot-password', otpLimiter, forgotPassword);
router.post('/reset-password', otpLimiter, resetPassword);

router.post('/login', authLimiter, login);
router.post('/google', authLimiter, googleAuth);

router.post('/logout', logout);
router.get('/me', protect, getMe);

module.exports = router;
