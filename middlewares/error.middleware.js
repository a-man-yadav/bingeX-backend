class AppError extends Error {
  constructor(message, statusCode = 500, details = null) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    if (details) this.details = details;
  }
}

const notFoundHandler = (req, res) =>
  res.status(404).json({
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  });

// eslint-disable-next-line no-unused-vars
const errorHandler = (err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  // Malformed JSON request payload
  if (err instanceof SyntaxError && err.type === 'entity.parse.failed') {
    return res.status(400).json({ message: 'Invalid JSON in request body' });
  }

  // Explicit application or Zod-normalized error
  if (err.statusCode) {
    return res.status(err.statusCode).json({
      message: err.message,
      ...(err.details ? { errors: err.details } : {}),
    });
  }

  // Zod validation error (if thrown directly)
  if (err.name === 'ZodError' && Array.isArray(err.issues)) {
    const messages = err.issues.map((issue) => issue.message);
    return res.status(400).json({
      message: messages[0] || 'Validation failed',
      errors: messages,
    });
  }

  // Mongoose validation error
  if (err.name === 'ValidationError' && err.errors) {
    const messages = Object.values(err.errors).map((e) => e.message);
    return res.status(400).json({
      message: messages[0] || 'Validation failed',
      errors: messages,
    });
  }

  // Mongoose invalid ObjectId cast error
  if (err.name === 'CastError') {
    return res.status(400).json({ message: `Invalid ${err.path || 'resource'} ID` });
  }

  // MongoDB duplicate key error
  if (err.code === 11000) {
    const field = Object.keys(err.keyPattern || {})[0] || 'field';
    return res.status(409).json({ message: `Record with this ${field} already exists` });
  }

  // Upstream Axios / TMDB errors
  if (err.isAxiosError || err.response || err.request) {
    if (err.response) {
      const upstreamStatus = err.response.status;
      const upstreamMsg = err.response.data?.status_message || 'Upstream request failed';
      if (upstreamStatus === 404) {
        return res.status(404).json({ message: upstreamMsg });
      }
      if (upstreamStatus === 429) {
        return res.status(429).json({ message: 'Rate limit exceeded. Please try again shortly.' });
      }
      if (upstreamStatus >= 500 || upstreamStatus === 401 || upstreamStatus === 403) {
        return res.status(502).json({ message: 'Upstream TMDB service error', upstreamStatus });
      }
      return res.status(400).json({ message: upstreamMsg });
    }

    if (err.code === 'ECONNABORTED') {
      return res.status(504).json({ message: 'Upstream request timed out' });
    }

    return res.status(502).json({ message: 'Unable to reach upstream service' });
  }

  console.error(`[Error] ${req.method} ${req.originalUrl}:`, err);

  const isProd = process.env.NODE_ENV === 'production';
  return res.status(500).json({
    message: isProd ? 'Internal server error' : err.message || 'Internal server error',
  });
};

module.exports = {
  AppError,
  notFoundHandler,
  errorHandler,
};
