const Watched = require('../models/watched.model');
const Watchlist = require('../models/watchlist.model');
const aiService = require('../services/ai.service');
const tmdbService = require('../services/tmdb.service');

const MAX_MESSAGE_CHARS = 500;

const buildUserContext = async (user) => {
  const [recentWatched, watchlistItems] = await Promise.all([
    Watched.find({ userId: user._id })
      .sort({ lastWatchedAt: -1 })
      .limit(15)
      .select('name year mediaType genres')
      .lean(),
    Watchlist.find({ userId: user._id })
      .sort({ createdAt: -1 })
      .limit(20)
      .select('name year mediaType')
      .lean(),
  ]);

  const genreCounts = new Map();
  for (const item of recentWatched) {
    for (const genre of item.genres || []) {
      if (genre?.name) {
        genreCounts.set(genre.name, (genreCounts.get(genre.name) || 0) + 1);
      }
    }
  }

  const favoriteGenres = Array.from(genreCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name]) => name);

  return {
    username: user.username,
    watchedTitles: recentWatched.map((i) => `${i.name}${i.year ? ` (${i.year})` : ''}`),
    watchlistTitles: watchlistItems.map((i) => `${i.name}${i.year ? ` (${i.year})` : ''}`),
    favoriteGenres,
  };
};

const chatWithRecommendations = async (req, res) => {
  try {
    const rawMessage = req.body?.message;
    const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';
    if (!message) {
      return res.status(400).json({ message: 'Please enter a message.' });
    }
    if (message.length > MAX_MESSAGE_CHARS) {
      return res.status(400).json({
        message: `Message cannot exceed ${MAX_MESSAGE_CHARS} characters.`,
      });
    }

    const history = Array.isArray(req.body?.history) ? req.body.history : [];
    const userContext = await buildUserContext(req.user);

    const aiResult = await aiService.generateMovieRecommendations({
      message,
      history,
      userContext,
    });

    const resolvedCards = await Promise.all(
      (aiResult.picks || []).map(async (pick) => {
        try {
          const card = await tmdbService.findTitleCard({
            title: pick.title,
            mediaType: pick.mediaType,
            year: pick.year,
          });
          if (!card) return null;
          return {
            ...card,
            reason: pick.reason || '',
          };
        } catch {
          return null;
        }
      })
    );

    const seenKeys = new Set();
    const cards = [];
    for (const card of resolvedCards) {
      if (!card) continue;
      const key = `${card.mediaType}:${card.id}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        cards.push(card);
      }
    }

    return res.status(200).json({
      reply: aiResult.reply,
      cards,
    });
  } catch (error) {
    if (error.statusCode === 503) {
      return res.status(503).json({ message: error.message });
    }
    const status = error.response?.status;
    console.error('Gemini chat error:', status || error.code, error.response?.data || error.message);

    if (status === 429) {
      return res.status(429).json({
        message: 'AI assistant is receiving too many requests right now. Try again shortly.',
      });
    }
    if (status === 400 || status === 401 || status === 403 || status === 404) {
      const upstreamMsg =
        error.response?.data?.error?.message ||
        (Array.isArray(error.response?.data) && error.response.data[0]?.error?.message);
      return res.status(502).json({
        message: upstreamMsg || `Gemini API returned ${status}.`,
      });
    }
    if (error.code === 'ECONNABORTED') {
      return res.status(504).json({ message: 'AI response timed out. Please try again.' });
    }
    return res.status(500).json({ message: error.message || 'Unable to generate recommendations.' });
  }
};

module.exports = {
  chatWithRecommendations,
};
