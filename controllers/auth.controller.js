const crypto = require('crypto');
const axios = require('axios');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const User = require('../models/user.model');
const { redis } = require('../db/redis');
const { ensureCsrfToken } = require('../middlewares/csrf.middleware');
const otpService = require('../services/otp.service');

const COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const OTP_TTL_SECONDS = 300;
const OTP_COOLDOWN_SECONDS = 60;
const MAX_OTP_ATTEMPTS = 5;
const MIN_FORGOT_PASSWORD_MS = 150;
const FORGOT_PASSWORD_RESPONSE_MESSAGE =
  'If an account exists with this email, a password reset OTP has been sent.';
const EMAIL_REGEX = /^\S+@\S+\.\S+$/;

const waitMinimumDuration = async (startedAt, minMs) => {
  const remaining = minMs - (Date.now() - startedAt);
  if (remaining > 0) {
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }
};

const otpKey = (value) => `otp:signup:${value}`;
const otpCooldownKey = (value) => `otp:cooldown:${value}`;
const resetOtpKey = (value) => `otp:reset:${value}`;
const resetCooldownKey = (value) => `otp:reset:cooldown:${value}`;

const hashOtp = (otp) => crypto.createHash('sha256').update(otp).digest('hex');

const verifyOtpHash = (submittedOtp, storedHash) => {
  const submittedBuffer = Buffer.from(hashOtp(submittedOtp), 'utf8');
  const storedBuffer = Buffer.from(storedHash, 'utf8');
  if (submittedBuffer.length !== storedBuffer.length) return false;
  return crypto.timingSafeEqual(submittedBuffer, storedBuffer);
};

const resolveEmailContact = (body = {}) => {
  const raw =
    (typeof body.email === 'string' && body.email.trim()) ||
    (typeof body.identifier === 'string' && body.identifier.trim()) ||
    '';

  if (!raw) return { error: 'Email is required' };

  const normalized = raw.toLowerCase();
  if (!EMAIL_REGEX.test(normalized)) {
    return { error: 'Please provide a valid email' };
  }
  return { type: 'email', value: normalized };
};

const generateToken = (user) => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET is not configured in .env');
  }

  return jwt.sign(
    {
      id: user._id,
      role: user.role,
      tokenVersion: user.tokenVersion ?? 0,
    },
    secret,
    {
      expiresIn: process.env.JWT_EXPIRES_IN || '7d',
    }
  );
};

const sanitizeUser = (user) => ({
  id: user._id,
  username: user.username,
  email: user.email,
  bio: user.bio || '',
  avatar: user.avatar || { url: null, publicId: null },
  banner: user.banner || { url: null, publicId: null },
  role: user.role,
  isEmailVerified: user.isEmailVerified,
  googleId: user.googleId,
});

const getCookieOptions = () => {
  const isProd = process.env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
  };
};

const sendAuthResponse = (req, res, statusCode, user, message) => {
  const token = generateToken(user);

  res.cookie('token', token, {
    ...getCookieOptions(),
    maxAge: COOKIE_MAX_AGE_MS,
  });

  const csrfToken = ensureCsrfToken(req, res);

  return res.status(statusCode).json({
    message,
    user: sanitizeUser(user),
    csrfToken,
  });
};

const buildGoogleUsername = (name, email) => {
  const raw = (name || email.split('@')[0] || 'user').replace(/\s+/g, '');
  const trimmed = raw.slice(0, 15);
  return trimmed.length >= 3 ? trimmed : trimmed.padEnd(3, '0');
};

const handleControllerError = (res, error) => {
  if (error.statusCode) {
    return res.status(error.statusCode).json({ message: error.message });
  }

  if (error.name === 'ValidationError') {
    const messages = Object.values(error.errors).map((err) => err.message);
    return res.status(400).json({ message: messages[0] || 'Validation failed', errors: messages });
  }

  if (error.code === 11000) {
    const field = Object.keys(error.keyPattern || {})[0] || 'field';
    return res.status(409).json({ message: `User with this ${field} already exists` });
  }

  return res.status(500).json({ message: error.message || 'Internal server error' });
};

const ensureOtpRedisReady = () => {
  if (redis.status !== 'ready') {
    const err = new Error(
      'Verification service is temporarily unavailable. Please try again shortly.'
    );
    err.statusCode = 503;
    throw err;
  }
};

const issueOtpRecord = async ({ key, cooldownKey, contactType, contactValue, data = {}, purpose }) => {
  ensureOtpRedisReady();
  const cooldownActive = await redis.get(cooldownKey);
  if (cooldownActive) {
    return { cooldown: true };
  }

  const otp = crypto.randomInt(100000, 1000000).toString();
  const payload = JSON.stringify({
    ...data,
    otpHash: hashOtp(otp),
    attempts: 0,
  });

  await redis.set(key, payload, 'EX', OTP_TTL_SECONDS);
  await redis.set(cooldownKey, '1', 'EX', OTP_COOLDOWN_SECONDS);
  try {
    await otpService.sendOtpNotification({ type: contactType, to: contactValue, otp, purpose });
  } catch (err) {
    await redis.del(key, cooldownKey).catch(() => {});
    throw err;
  }

  return { cooldown: false };
};

const verifyStoredOtp = async ({ key, otp, expiredMessage }) => {
  ensureOtpRedisReady();
  const storedRaw = await redis.get(key);
  if (!storedRaw) {
    return { errorStatus: 400, errorMessage: expiredMessage };
  }

  const stored = JSON.parse(storedRaw);
  const attempts = stored.attempts || 0;

  if (attempts >= MAX_OTP_ATTEMPTS) {
    await redis.del(key);
    return { errorStatus: 429, errorMessage: 'Too many invalid attempts. Please request a new OTP.' };
  }

  if (!verifyOtpHash(otp, stored.otpHash)) {
    const ttl = await redis.ttl(key);
    if (ttl > 0) {
      await redis.set(key, JSON.stringify({ ...stored, attempts: attempts + 1 }), 'EX', ttl);
    }
    return { errorStatus: 400, errorMessage: 'Invalid OTP' };
  }

  return { stored };
};

const issueSignupOtp = (emailValue, pendingData) =>
  issueOtpRecord({
    key: otpKey(emailValue),
    cooldownKey: otpCooldownKey(emailValue),
    contactType: 'email',
    contactValue: emailValue,
    data: pendingData,
    purpose: 'signup',
  });

/**
 * Step 1 (Signup page): Validate fields, store pending signup + OTP in Redis, and send OTP.
 */
const signup = async (req, res) => {
  try {
    const { username, email, identifier, password } = req.body || {};
    const contact = resolveEmailContact({ email, identifier });
    if (contact.error) {
      return res.status(400).json({ message: contact.error });
    }

    if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
      return res.status(400).json({
        message: 'Username, email, and password are required',
      });
    }

    const tempUser = new User({
      username,
      email: contact.value,
      password,
    });
    await tempUser.validate();

    const existingUser = await User.findOne({ email: tempUser.email });
    if (existingUser) {
      return res.status(409).json({ message: 'User already exists with this email' });
    }

    const passwordHash = await bcrypt.hash(password, 10);

    const { cooldown } = await issueSignupOtp(tempUser.email, {
      username: tempUser.username,
      email: tempUser.email,
      passwordHash,
    });

    if (cooldown) {
      return res.status(429).json({
        message: 'Please wait before requesting another OTP',
      });
    }

    return res.status(200).json({
      message: 'OTP sent to email. Please verify to complete signup.',
      sentTo: 'email',
      expiresIn: OTP_TTL_SECONDS,
    });
  } catch (error) {
    return handleControllerError(res, error);
  }
};

/**
 * Step 2 (Verify OTP page): Check OTP from Redis, create user in MongoDB, and issue auth cookie.
 */
const verifyOtp = async (req, res) => {
  try {
    const contact = resolveEmailContact(req.body);
    if (contact.error) {
      return res.status(400).json({ message: contact.error });
    }

    const rawOtp = req.body?.otp;
    const otp =
      typeof rawOtp === 'number' ? String(rawOtp) : typeof rawOtp === 'string' ? rawOtp.trim() : '';
    if (!otp) {
      return res.status(400).json({ message: 'OTP is required' });
    }

    const key = otpKey(contact.value);
    const verification = await verifyStoredOtp({
      key,
      otp,
      expiredMessage: 'OTP expired or not found. Please sign up again.',
    });
    if (verification.errorStatus) {
      return res.status(verification.errorStatus).json({ message: verification.errorMessage });
    }
    const { stored } = verification;

    const existingUser = await User.findOne({ email: stored.email });
    if (existingUser) {
      await redis.del(key, otpCooldownKey(contact.value));
      return res.status(409).json({ message: 'User already exists with this email' });
    }

    const user = new User({
      username: stored.username,
      email: stored.email,
      password: stored.passwordHash,
      isEmailVerified: true,
    });
    user.$locals.skipPasswordHash = true;
    await user.save();

    await redis.del(key, otpCooldownKey(contact.value));

    return sendAuthResponse(req, res, 201, user, 'Account verified and created successfully');
  } catch (error) {
    return handleControllerError(res, error);
  }
};

/**
 * Resend OTP for an existing pending signup stored in Redis.
 */
const resendOtp = async (req, res) => {
  try {
    ensureOtpRedisReady();
    const contact = resolveEmailContact(req.body);
    if (contact.error) {
      return res.status(400).json({ message: contact.error });
    }

    const storedRaw = await redis.get(otpKey(contact.value));
    if (!storedRaw) {
      return res.status(400).json({
        message: 'Pending signup expired or not found. Please submit the signup form again.',
      });
    }

    const { username, email, passwordHash } = JSON.parse(storedRaw);
    const { cooldown } = await issueSignupOtp(contact.value, {
      username,
      email,
      passwordHash,
    });

    if (cooldown) {
      return res.status(429).json({
        message: 'Please wait before requesting another OTP',
      });
    }

    return res.status(200).json({
      message: 'OTP resent to email',
      expiresIn: OTP_TTL_SECONDS,
    });
  } catch (error) {
    return handleControllerError(res, error);
  }
};

/**
 * Authenticate an existing user using email and password.
 */
const login = async (req, res) => {
  try {
    const { password } = req.body || {};
    const contact = resolveEmailContact(req.body);
    if (contact.error || !password) {
      return res.status(400).json({
        message: contact.error || 'Email and password are required',
      });
    }

    const user = await User.findOne({ email: contact.value }).select('+password');
    if (!user) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    if (!user.password && user.googleId) {
      return res.status(400).json({
        message: 'This account uses Google Sign-In. Please log in with Google.',
      });
    }

    const isPasswordValid = await user.comparePassword(password);
    if (!isPasswordValid) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    return sendAuthResponse(req, res, 200, user, 'Login successful');
  } catch (error) {
    return handleControllerError(res, error);
  }
};

/**
 * Authenticate or register a user using a Google ID token.
 */
const googleAuth = async (req, res) => {
  try {
    const { idToken } = req.body || {};

    if (!idToken) {
      return res.status(400).json({ message: 'Google idToken is required' });
    }

    let googlePayload;
    try {
      const response = await axios.get('https://oauth2.googleapis.com/tokeninfo', {
        params: { id_token: idToken },
        timeout: 5000,
      });
      googlePayload = response.data;
    } catch {
      return res.status(401).json({ message: 'Invalid or expired Google token' });
    }

    const { sub: googleId, email, email_verified: emailVerified, name, picture, aud } = googlePayload;

    if (!process.env.GOOGLE_CLIENT_ID) {
      return res.status(503).json({ message: 'Google Sign-In is not configured on the server' });
    }
    if (aud !== process.env.GOOGLE_CLIENT_ID) {
      return res.status(401).json({ message: 'Google token audience mismatch' });
    }

    if (!googleId || !email) {
      return res.status(400).json({ message: 'Google account did not return required profile data' });
    }

    const normalizedEmail = email.toLowerCase();
    const isVerified = emailVerified === true || emailVerified === 'true';
    if (!isVerified) {
      return res.status(401).json({ message: 'Google account email must be verified' });
    }

    let user = await User.findOne({
      $or: [{ googleId }, { email: normalizedEmail }],
    });

    if (user) {
      let needsSave = false;
      if (!user.googleId) {
        user.googleId = googleId;
        needsSave = true;
      }
      if (isVerified && !user.isEmailVerified) {
        user.isEmailVerified = true;
        needsSave = true;
      }
      if (picture && !user.avatar?.url) {
        user.avatar = { url: picture, publicId: null };
        needsSave = true;
      }
      if (needsSave) {
        await user.save();
      }
    } else {
      user = await User.create({
        username: buildGoogleUsername(name, normalizedEmail),
        email: normalizedEmail,
        googleId,
        isEmailVerified: isVerified,
        ...(picture && { avatar: { url: picture, publicId: null } }),
      });
    }

    return sendAuthResponse(req, res, 200, user, 'Google authentication successful');
  } catch (error) {
    return handleControllerError(res, error);
  }
};

/**
 * Send a password reset OTP to an existing user's email via Redis.
 * Always responds identically with normalized timing to prevent account enumeration.
 */
const forgotPassword = async (req, res) => {
  const startedAt = Date.now();
  try {
    const contact = resolveEmailContact(req.body);
    if (contact.error) {
      return res.status(400).json({ message: contact.error });
    }

    ensureOtpRedisReady();

    const cooldownKey = resetCooldownKey(contact.value);
    const cooldownActive = await redis.get(cooldownKey);
    if (cooldownActive) {
      await waitMinimumDuration(startedAt, MIN_FORGOT_PASSWORD_MS);
      return res.status(429).json({ message: 'Please wait before requesting another OTP' });
    }

    await redis.set(cooldownKey, '1', 'EX', OTP_COOLDOWN_SECONDS);

    const user = await User.findOne({ email: contact.value }).select('_id').lean();
    if (user) {
      const otp = crypto.randomInt(100000, 1000000).toString();
      const key = resetOtpKey(contact.value);
      const payload = JSON.stringify({
        otpHash: hashOtp(otp),
        attempts: 0,
      });

      await redis.set(key, payload, 'EX', OTP_TTL_SECONDS);

      // Dispatch email asynchronously so network/SMTP latency cannot leak whether the email exists
      Promise.resolve()
        .then(() =>
          otpService.sendOtpNotification({
            type: 'email',
            to: contact.value,
            otp,
            purpose: 'reset',
          })
        )
        .catch((err) => {
          console.error(`Password reset OTP delivery failed (${contact.value}):`, err.message);
          redis.del(key).catch(() => {});
        });
    }

    await waitMinimumDuration(startedAt, MIN_FORGOT_PASSWORD_MS);
    return res.status(200).json({
      message: FORGOT_PASSWORD_RESPONSE_MESSAGE,
      expiresIn: OTP_TTL_SECONDS,
    });
  } catch (error) {
    return handleControllerError(res, error);
  }
};

/**
 * Verify password reset OTP from Redis and update the user's password.
 */
const resetPassword = async (req, res) => {
  try {
    const contact = resolveEmailContact(req.body);
    if (contact.error) {
      return res.status(400).json({ message: contact.error });
    }

    const { newPassword } = req.body || {};
    const rawOtp = req.body?.otp;
    const otp =
      typeof rawOtp === 'number' ? String(rawOtp) : typeof rawOtp === 'string' ? rawOtp.trim() : '';

    if (!otp || typeof newPassword !== 'string' || !newPassword) {
      return res.status(400).json({ message: 'OTP and newPassword are required' });
    }

    const key = resetOtpKey(contact.value);
    const verification = await verifyStoredOtp({
      key,
      otp,
      expiredMessage: 'OTP expired or not found. Please request a new password reset.',
    });
    if (verification.errorStatus) {
      return res.status(verification.errorStatus).json({ message: verification.errorMessage });
    }

    const user = await User.findOne({ email: contact.value }).select('+password');
    if (!user) {
      await redis.del(key);
      return res.status(400).json({
        message: 'OTP expired or not found. Please request a new password reset.',
      });
    }

    user.password = newPassword;
    await user.save();

    await redis.del(key, resetCooldownKey(contact.value));
    res.clearCookie('token', getCookieOptions());

    return res.status(200).json({
      message: 'Password reset successful. Please log in with your new password.',
    });
  } catch (error) {
    return handleControllerError(res, error);
  }
};

/**
 * Clear the auth cookie and log out the user.
 */
const logout = (req, res) => {
  res.clearCookie('token', getCookieOptions());
  return res.status(200).json({ message: 'Logged out successfully' });
};

/**
 * Return the currently authenticated user and ensure a bound CSRF token exists.
 */
const getMe = (req, res) => {
  const csrfToken = ensureCsrfToken(req, res);
  return res.status(200).json({ user: sanitizeUser(req.user), csrfToken });
};

/**
 * Issue/refresh a CSRF token bound to an httpOnly cookie for cross-origin SPAs.
 */
const getCsrfToken = (req, res) => {
  const csrfToken = ensureCsrfToken(req, res);
  return res.status(200).json({ csrfToken });
};

module.exports = {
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
};
