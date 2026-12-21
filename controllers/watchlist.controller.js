const Watchlist = require('../models/watchlist.model');
const User = require('../models/user.model');
const tmdbService = require('../services/tmdb.service');
const { runInTransaction } = require('../utils/dbTransaction');

const MEDIA_TYPES = new Set(['movie', 'tv']);
const isDigits = (value) => /^\d+$/.test(String(value));
const withSession = (options, session) => (session ? { ...options, session } : options);

const handleError = (res, error) => {
  if (error.code === 11000) {
    const field = Object.keys(error.keyPattern || {})[0] || 'record';
    return res.status(409).json({ message: `Conflict: duplicate ${field}` });
  }
  if (error.name === 'ValidationError' && error.errors) {
    const messages = Object.values(error.errors).map((e) => e.message);
    return res.status(400).json({ message: messages[0] || 'Validation failed', errors: messages });
  }
  if (error.response?.status === 404) {
    return res.status(404).json({ message: 'TMDB item not found' });
  }
  if (error.response) {
    return res.status(502).json({ message: 'Upstream TMDB service error' });
  }
  return res.status(500).json({ message: error.message || 'Internal server error' });
};

const getWatchlist = async (req, res) => {
  try {
    const { mediaType } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));

    const filter = { userId: req.user._id };
    if (mediaType) {
      if (!MEDIA_TYPES.has(mediaType)) {
        return res.status(400).json({ message: 'mediaType must be movie or tv' });
      }
      filter.mediaType = mediaType;
    }

    const [items, totalResults] = await Promise.all([
      Watchlist.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Watchlist.countDocuments(filter),
    ]);

    return res.status(200).json({
      page,
      totalPages: Math.max(1, Math.ceil(totalResults / limit)),
      totalResults,
      results: items,
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const getWatchlistIds = async (req, res) => {
  try {
    const items = await Watchlist.find({ userId: req.user._id })
      .select('tmdbId mediaType -_id')
      .lean();
    return res.status(200).json({
      keys: items.map((item) => `${item.mediaType}:${item.tmdbId}`),
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const checkInWatchlist = async (req, res) => {
  try {
    const { mediaType, tmdbId } = req.params;
    if (!MEDIA_TYPES.has(mediaType)) {
      return res.status(400).json({ message: 'mediaType must be movie or tv' });
    }
    if (!isDigits(tmdbId)) {
      return res.status(400).json({ message: 'Valid numeric tmdbId is required' });
    }

    const exists = await Watchlist.exists({
      userId: req.user._id,
      tmdbId: Number(tmdbId),
      mediaType,
    });

    return res.status(200).json({ inWatchlist: Boolean(exists) });
  } catch (error) {
    return handleError(res, error);
  }
};

const addToWatchlist = async (req, res) => {
  try {
    const { mediaType, tmdbId } = req.params;
    if (!MEDIA_TYPES.has(mediaType)) {
      return res.status(400).json({ message: 'mediaType must be movie or tv' });
    }
    if (!isDigits(tmdbId)) {
      return res.status(400).json({ message: 'Valid numeric tmdbId is required' });
    }

    const numericId = Number(tmdbId);
    const existingOutside = await Watchlist.findOne({
      userId: req.user._id,
      tmdbId: numericId,
      mediaType,
    }).lean();

    if (existingOutside) {
      return res.status(200).json({ message: 'Already in watchlist', item: existingOutside });
    }

    const details = await tmdbService.getMediaSnapshot({ mediaType, id: numericId });

    const { created, item } = await runInTransaction(async (session, onRollback) => {
      const existing = await Watchlist.findOne(
        { userId: req.user._id, tmdbId: numericId, mediaType },
        null,
        withSession({}, session)
      );

      if (existing) {
        return { created: false, item: existing };
      }

      const [createdItem] = await Watchlist.create(
        [
          {
            userId: req.user._id,
            tmdbId: numericId,
            mediaType,
            name: details.name,
            year: details.launchYear,
            poster: details.poster,
            backdrop: details.backdrop,
            tmdbRating: details.rating,
            genres: details.genres || [],
          },
        ],
        withSession({}, session)
      );

      onRollback?.(() => Watchlist.deleteOne({ _id: createdItem._id }));

      await User.findByIdAndUpdate(
        req.user._id,
        { $addToSet: { watchlist: createdItem._id } },
        withSession({}, session)
      );

      return { created: true, item: createdItem };
    });

    return res.status(created ? 201 : 200).json({
      message: created ? 'Added to watchlist' : 'Already in watchlist',
      item,
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const removeFromWatchlist = async (req, res) => {
  try {
    const { mediaType, tmdbId } = req.params;
    if (!MEDIA_TYPES.has(mediaType)) {
      return res.status(400).json({ message: 'mediaType must be movie or tv' });
    }
    if (!isDigits(tmdbId)) {
      return res.status(400).json({ message: 'Valid numeric tmdbId is required' });
    }

    const removed = await runInTransaction(async (session, onRollback) => {
      const doc = await Watchlist.findOneAndDelete(
        {
          userId: req.user._id,
          tmdbId: Number(tmdbId),
          mediaType,
        },
        withSession({}, session)
      );

      if (!doc) return null;

      onRollback?.(() => Watchlist.create([doc.toObject()]).catch(() => {}));

      await User.findByIdAndUpdate(
        req.user._id,
        { $pull: { watchlist: doc._id } },
        withSession({}, session)
      );

      return doc;
    });

    if (!removed) {
      return res.status(404).json({ message: 'Item not found in watchlist' });
    }

    return res.status(200).json({ message: 'Removed from watchlist' });
  } catch (error) {
    return handleError(res, error);
  }
};

module.exports = {
  getWatchlist,
  getWatchlistIds,
  checkInWatchlist,
  addToWatchlist,
  removeFromWatchlist,
};
