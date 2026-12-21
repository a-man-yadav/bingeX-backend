const crypto = require('crypto');

const CSRF_COOKIE_NAME = 'csrfSecret';
const CSRF_HEADER_NAME = 'x-csrf-token';
const CSRF_COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const normalizeOrigin = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
};

const getAllowedOrigins = () => {
  const raw = process.env.CLIENT_URL || 'http://localhost:5173';
  const origins = new Set();

  for (const part of raw.split(',')) {
    const normalized = normalizeOrigin(part);
    if (normalized) origins.add(normalized);
  }

  if (process.env.NODE_ENV !== 'production') {
    if (origins.has('http://localhost:5173')) origins.add('http://127.0.0.1:5173');
    if (origins.has('http://127.0.0.1:5173')) origins.add('http://localhost:5173');
  }

  return origins;
};

const isTrustedOrigin = (originHeader, req = null) => {
  const normalized = normalizeOrigin(originHeader);
  if (!normalized) return false;

  const allowed = getAllowedOrigins();
  if (allowed.has(normalized)) return true;

  if (req) {
    const host = req.get?.('host');
    if (host) {
      const serverOrigin = normalizeOrigin(`${req.protocol || 'http'}://${host}`);
      if (serverOrigin && normalized === serverOrigin) {
        return true;
      }
    }
  }

  return false;
};

const getCsrfCookieOptions = () => {
  const isProd = process.env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    path: '/',
  };
};

const getSigningKey = () => {
  const key = process.env.CSRF_SECRET || process.env.JWT_SECRET;
  if (!key) {
    throw new Error('CSRF_SECRET or JWT_SECRET must be configured in .env');
  }
  return key;
};

const signCsrfToken = (secret) =>
  crypto.createHmac('sha256', getSigningKey()).update(secret).digest('hex');

const verifyCsrfToken = (secret, providedToken) => {
  if (
    typeof secret !== 'string' ||
    typeof providedToken !== 'string' ||
    secret.length < 32 ||
    !providedToken
  ) {
    return false;
  }

  const expected = signCsrfToken(secret);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(providedToken.trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
};

const ensureCsrfToken = (req, res) => {
  let secret = req.cookies?.[CSRF_COOKIE_NAME];
  if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/i.test(secret)) {
    secret = crypto.randomBytes(32).toString('hex');
    res.cookie(CSRF_COOKIE_NAME, secret, {
      ...getCsrfCookieOptions(),
      maxAge: CSRF_COOKIE_MAX_AGE_MS,
    });
  }

  const token = signCsrfToken(secret);
  res.setHeader('X-CSRF-Token', token);
  return token;
};

const sendCsrfError = (res, message) =>
  res.status(403).json({
    message,
    code: 'CSRF_ERROR',
  });

const csrfProtection = (req, res, next) => {
  if (SAFE_METHODS.has(req.method)) {
    return next();
  }

  const hasAuthCookie = Boolean(req.cookies?.token);
  const hasCsrfCookie = Boolean(req.cookies?.[CSRF_COOKIE_NAME]);
  const authHeader = req.headers?.authorization;
  const isBearerOnly =
    !hasAuthCookie &&
    !hasCsrfCookie &&
    typeof authHeader === 'string' &&
    authHeader.startsWith('Bearer ');

  const originHeader = req.get?.('origin');
  const refererHeader = req.get?.('referer');
  const secFetchSite = req.get?.('sec-fetch-site');

  // 1. Validate request origin whenever browser headers or auth cookies are present
  if (originHeader) {
    if (!isTrustedOrigin(originHeader, req)) {
      return sendCsrfError(res, 'Untrusted request origin');
    }
  } else if (refererHeader) {
    if (!isTrustedOrigin(refererHeader, req)) {
      return sendCsrfError(res, 'Untrusted request referer');
    }
  } else if (hasAuthCookie || secFetchSite === 'cross-site') {
    return sendCsrfError(res, 'Missing request origin for state-changing request');
  }

  // Stateless Bearer-only API clients without cookies do not carry ambient credentials
  if (isBearerOnly) {
    return next();
  }

  // 2. Validate bound CSRF token for browser/cookie state-changing requests
  const shouldEnforceToken =
    hasAuthCookie || hasCsrfCookie || Boolean(originHeader || refererHeader || secFetchSite);

  if (shouldEnforceToken) {
    const secret = req.cookies?.[CSRF_COOKIE_NAME];
    const providedToken = req.get?.(CSRF_HEADER_NAME) || req.headers?.[CSRF_HEADER_NAME];
    if (!verifyCsrfToken(secret, providedToken)) {
      return sendCsrfError(res, 'Invalid or missing CSRF token');
    }
  }

  return next();
};

module.exports = {
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  getAllowedOrigins,
  isTrustedOrigin,
  ensureCsrfToken,
  signCsrfToken,
  verifyCsrfToken,
  csrfProtection,
};
