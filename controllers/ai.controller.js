const Watched = require('../models/watched.model');
const Watchlist = require('../models/watchlist.model');
const aiService = require('../services/ai.service');
const tmdbService = require('../services/tmdb.service');

const MAX_MESSAGE_CHARS = 500;

const buildUserContext = async (user) => {
  const [recentWatched, watchlistItems, allWatchedKeys, allWatchlistKeys] = await Promise.all([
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
    Watched.find({ userId: user._id }).select('tmdbId mediaType -_id').lean(),
    Watchlist.find({ userId: user._id }).select('tmdbId mediaType -_id').lean(),
  ]);

  const genreCounts = new Map();
  for (const item of recentWatched) {
    for (const genre of item.genres || []) {
      if (genre?.name) {
        const current = genreCounts.get(genre.name) || { count: 0, id: genre.id || null };
        current.count += 1;
        if (!current.id && genre.id) current.id = genre.id;
        genreCounts.set(genre.name, current);
      }
    }
  }

  const sortedGenres = Array.from(genreCounts.entries()).sort((a, b) => b[1].count - a[1].count);
  const favoriteGenres = sortedGenres.slice(0, 5).map(([name]) => name);
  const topGenreEntry = sortedGenres[0];

  const excludedKeys = new Set([
    ...allWatchedKeys.map((i) => `${i.mediaType}:${i.tmdbId}`),
    ...allWatchlistKeys.map((i) => `${i.mediaType}:${i.tmdbId}`),
  ]);

  return {
    username: user.username,
    watchedTitles: recentWatched.map((i) => `${i.name}${i.year ? ` (${i.year})` : ''}`),
    watchlistTitles: watchlistItems.map((i) => `${i.name}${i.year ? ` (${i.year})` : ''}`),
    favoriteGenres,
    favoriteGenre: topGenreEntry ? { name: topGenreEntry[0], id: topGenreEntry[1].id } : null,
    excludedKeys,
  };
};

const buildTmdbFallbackRecommendations = async (userContext) => {
  const favGenre = userContext.favoriteGenre;
  let pool = [];

  if (favGenre?.id) {
    const discovered = await tmdbService.discoverMedia({
      mediaType: 'movie',
      genre: String(favGenre.id),
      minRating: '7.0',
      page: 1,
    });
    pool = discovered?.results || [];
  }

  if (pool.length === 0) {
    const trending = await tmdbService.getTrending({
      mediaType: 'all',
      timeWindow: 'week',
      page: 1,
    });
    pool = trending?.results || [];
  }

  const seen = new Set();
  const cards = [];
  for (const item of pool) {
    const key = `${item.mediaType}:${item.id}`;
    if (seen.has(key) || userContext.excludedKeys?.has(key)) continue;
    seen.add(key);
    cards.push({
      ...item,
      reason: favGenre?.name
        ? `Top-rated ${favGenre.name} pick matching your history`
        : 'Trending right now on BingeX',
    });
    if (cards.length >= 6) break;
  }

  const reply = favGenre?.name
    ? `BingeX AI is momentarily busy, so here are top-rated ${favGenre.name} picks you haven't watched yet:`
    : 'BingeX AI is momentarily busy, so here are trending picks you might enjoy:';

  return { reply, cards };
};

const chatWithRecommendations = async (req, res, next) => {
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

    let aiResult;
    try {
      aiResult = await aiService.generateMovieRecommendations({
        message,
        history,
        userContext,
      });
    } catch (aiError) {
      console.warn('AI provider failed, using TMDB fallback:', aiError.response?.status || aiError.message);
      const fallback = await buildTmdbFallbackRecommendations(userContext).catch(() => null);
      if (fallback && fallback.cards.length > 0) {
        return res.status(200).json(fallback);
      }
      throw aiError;
    }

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
      if (!seenKeys.has(key) && !userContext.excludedKeys.has(key)) {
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
    console.error('AI chat error:', status || error.code, error.response?.data || error.message);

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
        message: upstreamMsg || `AI API returned ${status}.`,
      });
    }
    if (error.code === 'ECONNABORTED') {
      return res.status(504).json({ message: 'AI response timed out. Please try again.' });
    }
    return next(error);
  }
};

module.exports = {
  chatWithRecommendations,
};
