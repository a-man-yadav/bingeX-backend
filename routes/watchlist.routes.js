const express = require('express');
const { protect } = require('../middlewares/auth.middleware');
const {
  getWatchlist,
  getWatchlistIds,
  checkInWatchlist,
  addToWatchlist,
  removeFromWatchlist,
} = require('../controllers/watchlist.controller');

const router = express.Router();

router.use(protect);

router.get('/', getWatchlist);
router.get('/ids', getWatchlistIds);
router.get('/check/:mediaType/:tmdbId', checkInWatchlist);
router.post('/:mediaType/:tmdbId', addToWatchlist);
router.delete('/:mediaType/:tmdbId', removeFromWatchlist);

module.exports = router;
