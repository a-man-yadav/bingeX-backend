const formatZodError = (zodError) => {
  const messages = (zodError?.issues || []).map((issue) => issue.message);
  return {
    message: messages[0] || 'Invalid request data',
    errors: messages,
  };
};

const validate = (schemas = {}) => (req, res, next) => {
  const validated = {};

  if (schemas.params) {
    const parsed = schemas.params.safeParse(req.params || {});
    if (!parsed.success) {
      return res.status(400).json(formatZodError(parsed.error));
    }
    validated.params = parsed.data;
    Object.assign(req.params, parsed.data);
  }

  if (schemas.query) {
    const parsed = schemas.query.safeParse(req.query || {});
    if (!parsed.success) {
      return res.status(400).json(formatZodError(parsed.error));
    }
    validated.query = parsed.data;
  }

  if (schemas.body) {
    const parsed = schemas.body.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json(formatZodError(parsed.error));
    }
    validated.body = parsed.data;
    req.body = parsed.data;
  }

  req.validated = validated;
  return next();
};

module.exports = { validate };
