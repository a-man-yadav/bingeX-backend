const mongoose = require('mongoose');
const Playlist = require('../models/playlist.model');
const tmdbService = require('../services/tmdb.service');

const MEDIA_TYPES = new Set(['movie', 'tv']);
const VISIBILITIES = new Set(['public', 'private']);
const isDigits = (value) => /^\d+$/.test(String(value));
const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const normalizeTags = (rawTags) => {
  if (rawTags === undefined) return undefined;
  const list = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === 'string'
      ? rawTags.split(',')
      : [];

  const unique = new Set();
  for (const tag of list) {
    if (typeof tag === 'string') {
      const cleaned = tag.trim().toLowerCase();
      if (cleaned) unique.add(cleaned.slice(0, 30));
    }
  }
  return Array.from(unique).slice(0, 10);
};

const getOwnerId = (playlist) =>
  playlist.userId?._id ? playlist.userId._id.toString() : playlist.userId.toString();

const formatPlaylist = (playlist, currentUserId, includeItems = true) => {
  const userIdStr = currentUserId ? currentUserId.toString() : null;
  const ownerIdStr = getOwnerId(playlist);
  const items = playlist.items || [];
  const coverPosters = items
    .map((item) => item.poster)
    .filter(Boolean)
    .slice(0, 4);

  const creator = playlist.userId?._id
    ? {
        id: playlist.userId._id,
        username: playlist.userId.username,
        avatar: playlist.userId.avatar || { url: null, publicId: null },
      }
    : { id: playlist.userId };

  return {
    id: playlist._id,
    creator,
    title: playlist.title,
    description: playlist.description || '',
    tags: playlist.tags || [],
    visibility: playlist.visibility,
    itemsCount: items.length,
    itemKeys: items.map((item) => `${item.mediaType}:${item.tmdbId}`),
    coverPosters,
    likesCount: playlist.likesCount || 0,
    savesCount: playlist.savesCount || 0,
    clonedFrom: playlist.clonedFrom || null,
    isOwner: Boolean(userIdStr && ownerIdStr === userIdStr),
    isLiked: Boolean(userIdStr && (playlist.likedBy || []).some((id) => id.toString() === userIdStr)),
    isSaved: Boolean(userIdStr && (playlist.savedBy || []).some((id) => id.toString() === userIdStr)),
    createdAt: playlist.createdAt,
    updatedAt: playlist.updatedAt,
    ...(includeItems && { items }),
  };
};

const handleError = (res, error) => {
  if (error.name === 'ValidationError') {
    const messages = Object.values(error.errors).map((err) => err.message);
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

const createPlaylist = async (req, res) => {
  try {
    const { title, description, tags, visibility } = req.body || {};
    const vis = visibility || 'private';

    if (!VISIBILITIES.has(vis)) {
      return res.status(400).json({ message: 'visibility must be public or private' });
    }

    const playlist = await Playlist.create({
      userId: req.user._id,
      title,
      description: typeof description === 'string' ? description : '',
      tags: normalizeTags(tags) || [],
      visibility: vis,
    });

    return res.status(201).json({
      message: 'Playlist created successfully',
      playlist: formatPlaylist(playlist, req.user._id),
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const getMyPlaylists = async (req, res) => {
  try {
    const { visibility } = req.query;
    const filter = { userId: req.user._id };

    if (visibility) {
      if (!VISIBILITIES.has(visibility)) {
        return res.status(400).json({ message: 'visibility must be public or private' });
      }
      filter.visibility = visibility;
    }

    const playlists = await Playlist.find(filter).sort({ updatedAt: -1 }).lean();

    return res.status(200).json({
      totalResults: playlists.length,
      results: playlists.map((p) => formatPlaylist(p, req.user._id, false)),
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const getSavedPlaylists = async (req, res) => {
  try {
    const playlists = await Playlist.find({
      savedBy: req.user._id,
      $or: [{ visibility: 'public' }, { userId: req.user._id }],
    })
      .populate('userId', 'username avatar')
      .sort({ updatedAt: -1 })
      .lean();

    return res.status(200).json({
      totalResults: playlists.length,
      results: playlists.map((p) => formatPlaylist(p, req.user._id, false)),
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const searchPublicPlaylists = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const query = typeof req.query.query === 'string' ? req.query.query.trim().slice(0, 100) : '';
    const tag = typeof req.query.tag === 'string' ? req.query.tag.trim().toLowerCase().slice(0, 30) : '';
    const sortBy = req.query.sortBy || 'popular';

    const filter = { visibility: 'public' };
    if (query) {
      const regex = new RegExp(escapeRegex(query), 'i');
      filter.$or = [{ title: regex }, { description: regex }, { tags: regex }];
    }
    if (tag) {
      filter.tags = tag;
    }

    const sortMap = {
      popular: { likesCount: -1, savesCount: -1, createdAt: -1 },
      likes: { likesCount: -1, createdAt: -1 },
      saves: { savesCount: -1, createdAt: -1 },
      newest: { createdAt: -1 },
    };
    const sort = sortMap[sortBy] || sortMap.popular;

    const [playlists, totalResults] = await Promise.all([
      Playlist.find(filter)
        .populate('userId', 'username avatar')
        .sort(sort)
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Playlist.countDocuments(filter),
    ]);

    return res.status(200).json({
      page,
      totalPages: Math.max(1, Math.ceil(totalResults / limit)),
      totalResults,
      results: playlists.map((p) => formatPlaylist(p, req.user?._id, false)),
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const getPlaylistById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ message: 'Invalid playlist id' });
    }

    const playlist = await Playlist.findById(id).populate('userId', 'username avatar').lean();
    if (!playlist) {
      return res.status(404).json({ message: 'Playlist not found' });
    }

    if (playlist.visibility === 'private') {
      if (!req.user) {
        return res.status(401).json({ message: 'Please log in first' });
      }
      if (getOwnerId(playlist) !== req.user._id.toString()) {
        return res.status(403).json({ message: 'This playlist is private' });
      }
    }

    return res.status(200).json({
      playlist: formatPlaylist(playlist, req.user?._id, true),
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const updatePlaylist = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ message: 'Invalid playlist id' });
    }

    const playlist = await Playlist.findById(id);
    if (!playlist) {
      return res.status(404).json({ message: 'Playlist not found' });
    }
    if (getOwnerId(playlist) !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Only the owner can edit this playlist' });
    }

    const { title, description, tags, visibility } = req.body || {};

    if (title !== undefined) playlist.title = title;
    if (description !== undefined) playlist.description = description;
    if (tags !== undefined) playlist.tags = normalizeTags(tags);
    if (visibility !== undefined) {
      if (!VISIBILITIES.has(visibility)) {
        return res.status(400).json({ message: 'visibility must be public or private' });
      }
      playlist.visibility = visibility;
    }

    await playlist.save();

    return res.status(200).json({
      message: 'Playlist updated successfully',
      playlist: formatPlaylist(playlist, req.user._id),
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const deletePlaylist = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ message: 'Invalid playlist id' });
    }

    const playlist = await Playlist.findById(id);
    if (!playlist) {
      return res.status(404).json({ message: 'Playlist not found' });
    }
    if (getOwnerId(playlist) !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Only the owner can delete this playlist' });
    }

    await playlist.deleteOne();
    return res.status(200).json({ message: 'Playlist deleted successfully' });
  } catch (error) {
    return handleError(res, error);
  }
};

const addItemToPlaylist = async (req, res) => {
  try {
    const { id, mediaType, tmdbId } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ message: 'Invalid playlist id' });
    }
    if (!MEDIA_TYPES.has(mediaType)) {
      return res.status(400).json({ message: 'mediaType must be movie or tv' });
    }
    if (!isDigits(tmdbId)) {
      return res.status(400).json({ message: 'Valid numeric tmdbId is required' });
    }

    const playlist = await Playlist.findById(id);
    if (!playlist) {
      return res.status(404).json({ message: 'Playlist not found' });
    }
    if (getOwnerId(playlist) !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Only the owner can modify this playlist' });
    }

    const numericId = Number(tmdbId);
    const exists = playlist.items.some(
      (item) => item.tmdbId === numericId && item.mediaType === mediaType
    );
    if (exists) {
      return res.status(200).json({
        message: 'Item already in playlist',
        playlist: formatPlaylist(playlist, req.user._id),
      });
    }

    const details = await tmdbService.getMediaSnapshot({ mediaType, id: numericId });

    playlist.items.push({
      tmdbId: numericId,
      mediaType,
      name: details.name,
      year: details.launchYear,
      poster: details.poster,
      backdrop: details.backdrop,
      tmdbRating: details.rating,
      genres: details.genres || [],
      addedAt: new Date(),
    });

    await playlist.save();

    return res.status(201).json({
      message: 'Added to playlist',
      playlist: formatPlaylist(playlist, req.user._id),
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const removeItemFromPlaylist = async (req, res) => {
  try {
    const { id, mediaType, tmdbId } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ message: 'Invalid playlist id' });
    }
    if (!MEDIA_TYPES.has(mediaType)) {
      return res.status(400).json({ message: 'mediaType must be movie or tv' });
    }
    if (!isDigits(tmdbId)) {
      return res.status(400).json({ message: 'Valid numeric tmdbId is required' });
    }

    const playlist = await Playlist.findById(id);
    if (!playlist) {
      return res.status(404).json({ message: 'Playlist not found' });
    }
    if (getOwnerId(playlist) !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Only the owner can modify this playlist' });
    }

    const numericId = Number(tmdbId);
    const beforeLength = playlist.items.length;
    playlist.items = playlist.items.filter(
      (item) => !(item.tmdbId === numericId && item.mediaType === mediaType)
    );

    if (playlist.items.length === beforeLength) {
      return res.status(404).json({ message: 'Item not found in playlist' });
    }

    await playlist.save();
    return res.status(200).json({
      message: 'Removed from playlist',
      playlist: formatPlaylist(playlist, req.user._id),
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const toggleArrayMembership = async (playlist, userId, arrayField, countField) => {
  const userIdStr = userId.toString();
  const alreadyPresent = playlist[arrayField].some((id) => id.toString() === userIdStr);

  if (alreadyPresent) {
    playlist[arrayField] = playlist[arrayField].filter((id) => id.toString() !== userIdStr);
  } else {
    playlist[arrayField].push(userId);
  }

  playlist[countField] = playlist[arrayField].length;
  await playlist.save();
  return !alreadyPresent;
};

const toggleLikePlaylist = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ message: 'Invalid playlist id' });
    }

    const playlist = await Playlist.findById(id);
    if (!playlist) {
      return res.status(404).json({ message: 'Playlist not found' });
    }
    if (playlist.visibility === 'private' && getOwnerId(playlist) !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Cannot like a private playlist' });
    }

    const liked = await toggleArrayMembership(playlist, req.user._id, 'likedBy', 'likesCount');

    return res.status(200).json({
      message: liked ? 'Playlist liked' : 'Playlist unliked',
      liked,
      likesCount: playlist.likesCount,
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const toggleSavePlaylist = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ message: 'Invalid playlist id' });
    }

    const playlist = await Playlist.findById(id);
    if (!playlist) {
      return res.status(404).json({ message: 'Playlist not found' });
    }
    if (playlist.visibility === 'private' && getOwnerId(playlist) !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Cannot save a private playlist' });
    }

    const saved = await toggleArrayMembership(playlist, req.user._id, 'savedBy', 'savesCount');

    return res.status(200).json({
      message: saved ? 'Playlist saved' : 'Playlist unsaved',
      saved,
      savesCount: playlist.savesCount,
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const clonePlaylist = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ message: 'Invalid playlist id' });
    }

    const source = await Playlist.findById(id).lean();
    if (!source) {
      return res.status(404).json({ message: 'Playlist not found' });
    }
    if (source.visibility === 'private' && getOwnerId(source) !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Cannot clone a private playlist' });
    }

    const requestedVisibility = req.body?.visibility || 'private';
    if (!VISIBILITIES.has(requestedVisibility)) {
      return res.status(400).json({ message: 'visibility must be public or private' });
    }

    const customTitle =
      typeof req.body?.title === 'string' && req.body.title.trim()
        ? req.body.title.trim()
        : `${source.title} (Copy)`.slice(0, 80);

    const cloned = await Playlist.create({
      userId: req.user._id,
      title: customTitle,
      description: source.description || '',
      tags: source.tags || [],
      visibility: requestedVisibility,
      items: (source.items || []).map((item) => ({
        ...item,
        addedAt: new Date(),
      })),
      clonedFrom: source._id,
    });

    return res.status(201).json({
      message: 'Playlist cloned successfully',
      playlist: formatPlaylist(cloned, req.user._id),
    });
  } catch (error) {
    return handleError(res, error);
  }
};

module.exports = {
  createPlaylist,
  getMyPlaylists,
  getSavedPlaylists,
  searchPublicPlaylists,
  getPlaylistById,
  updatePlaylist,
  deletePlaylist,
  addItemToPlaylist,
  removeItemFromPlaylist,
  toggleLikePlaylist,
  toggleSavePlaylist,
  clonePlaylist,
};
