const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { protect } = require('../middlewares/auth.middleware');
const { validate } = require('../middlewares/validate.middleware');
const { aiChatBodySchema } = require('../validators/schemas');
const { chatWithRecommendations } = require('../controllers/ai.controller');

const router = express.Router();

const aiRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.user?._id ? `user:${req.user._id}` : 'anonymous'),
  message: {
    message: 'You have reached the chat limit for now. Please wait a few minutes and try again.',
  },
});

router.use(protect);
router.post('/chat', aiRateLimiter, validate({ body: aiChatBodySchema }), chatWithRecommendations);

module.exports = router;
