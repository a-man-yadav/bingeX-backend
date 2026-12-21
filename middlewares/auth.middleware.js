const jwt = require('jsonwebtoken');
const User = require('../models/user.model');

const extractToken = (req) => {
  if (req.cookies?.token) {
    return req.cookies.token;
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }

  return null;
};

const resolveAuthUser = async (req) => {
  const token = extractToken(req);
  if (!token) {
    return { status: 401, message: 'Please log in first' };
  }

  const secret = process.env.JWT_SECRET;
  if (!secret) {
    return { status: 500, message: 'JWT_SECRET is not configured in .env' };
  }

  let decoded;
  try {
    decoded = jwt.verify(token, secret);
  } catch {
    return { status: 401, message: 'Invalid or expired token. Please log in again.' };
  }

  const user = await User.findById(decoded.id);
  if (!user) {
    return { status: 401, message: 'User no longer exists' };
  }

  if (
    typeof decoded.tokenVersion !== 'number' ||
    decoded.tokenVersion !== (user.tokenVersion ?? 0)
  ) {
    return { status: 401, message: 'Session expired or invalidated. Please log in again.' };
  }

  return { user };
};

const protect = async (req, res, next) => {
  try {
    const result = await resolveAuthUser(req);
    if (result.status) {
      return res.status(result.status).json({ message: result.message });
    }
    req.user = result.user;
    return next();
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Internal server error' });
  }
};

const optionalAuth = async (req, res, next) => {
  try {
    const result = await resolveAuthUser(req);
    req.user = result.user || null;
    return next();
  } catch {
    req.user = null;
    return next();
  }
};

module.exports = { protect, optionalAuth, resolveAuthUser };
