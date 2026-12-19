const express = require('express');
const { protect, optionalAuth } = require('../middlewares/auth.middleware');
const { validate } = require('../middlewares/validate.middleware');
const {
  objectIdParam,
  playlistItemParamsSchema,
  createPlaylistSchema,
  updatePlaylistSchema,
} = require('../validators/schemas');
const {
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
} = require('../controllers/playlist.controller');

const router = express.Router();

// Public playlist search (optionalAuth enriches isLiked / isSaved if logged in)
router.get('/search', optionalAuth, searchPublicPlaylists);

// Authenticated user's own & saved playlists
router.get('/mine', protect, getMyPlaylists);
router.get('/saved', protect, getSavedPlaylists);
router.post('/', protect, validate({ body: createPlaylistSchema }), createPlaylist);

// Single playlist (private lists enforced inside controller via optionalAuth; edits protected)
router.get('/:id', optionalAuth, validate({ params: objectIdParam }), getPlaylistById);
router.patch('/:id', protect, validate({ params: objectIdParam, body: updatePlaylistSchema }), updatePlaylist);
router.delete('/:id', protect, validate({ params: objectIdParam }), deletePlaylist);

// Playlist items (movies & TV series only)
router.post(
  '/:id/items/:mediaType/:tmdbId',
  protect,
  validate({ params: playlistItemParamsSchema }),
  addItemToPlaylist
);
router.delete(
  '/:id/items/:mediaType/:tmdbId',
  protect,
  validate({ params: playlistItemParamsSchema }),
  removeItemFromPlaylist
);

// Social actions on playlists
router.post('/:id/like', protect, validate({ params: objectIdParam }), toggleLikePlaylist);
router.post('/:id/save', protect, validate({ params: objectIdParam }), toggleSavePlaylist);
router.post('/:id/clone', protect, validate({ params: objectIdParam }), clonePlaylist);

module.exports = router;
