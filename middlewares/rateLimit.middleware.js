const { rateLimit } = require('express-rate-limit');

const createLimiter = (windowMinutes, maxRequests, message) =>
  rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit: maxRequests,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message },
  });

const authLimiter = createLimiter(
  15,
  30,
  'Too many authentication attempts. Please try again after 15 minutes.'
);

const otpLimiter = createLimiter(
  15,
  10,
  'Too many OTP requests. Please try again after 15 minutes.'
);

module.exports = {
  authLimiter,
  otpLimiter,
};
