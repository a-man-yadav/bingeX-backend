const express = require('express');
const { protect, optionalAuth } = require('../middlewares/auth.middleware');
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
router.post('/', protect, createPlaylist);

// Single playlist (private lists enforced inside controller via optionalAuth; edits protected)
router.get('/:id', optionalAuth, getPlaylistById);
router.patch('/:id', protect, updatePlaylist);
router.delete('/:id', protect, deletePlaylist);

// Playlist items (movies & TV series only)
router.post('/:id/items/:mediaType/:tmdbId', protect, addItemToPlaylist);
router.delete('/:id/items/:mediaType/:tmdbId', protect, removeItemFromPlaylist);

// Social actions on playlists
router.post('/:id/like', protect, toggleLikePlaylist);
router.post('/:id/save', protect, toggleSavePlaylist);
router.post('/:id/clone', protect, clonePlaylist);

module.exports = router;
