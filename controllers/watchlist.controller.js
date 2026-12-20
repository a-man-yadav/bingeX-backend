const Watchlist = require('../models/watchlist.model');
const User = require('../models/user.model');
const tmdbService = require('../services/tmdb.service');

const MEDIA_TYPES = new Set(['movie', 'tv']);
const isDigits = (value) => /^\d+$/.test(String(value));

const handleError = (res, error) => {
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
    const existing = await Watchlist.findOne({
      userId: req.user._id,
      tmdbId: numericId,
      mediaType,
    });

    if (existing) {
      return res.status(200).json({ message: 'Already in watchlist', item: existing });
    }

    const details = await tmdbService.getMediaSnapshot({ mediaType, id: numericId });

    const item = await Watchlist.create({
      userId: req.user._id,
      tmdbId: numericId,
      mediaType,
      name: details.name,
      year: details.launchYear,
      poster: details.poster,
      backdrop: details.backdrop,
      tmdbRating: details.rating,
      genres: details.genres || [],
    });

    await User.findByIdAndUpdate(req.user._id, {
      $addToSet: { watchlist: item._id },
    });

    return res.status(201).json({ message: 'Added to watchlist', item });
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

    const removed = await Watchlist.findOneAndDelete({
      userId: req.user._id,
      tmdbId: Number(tmdbId),
      mediaType,
    });

    if (!removed) {
      return res.status(404).json({ message: 'Item not found in watchlist' });
    }

    await User.findByIdAndUpdate(req.user._id, {
      $pull: { watchlist: removed._id },
    });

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
