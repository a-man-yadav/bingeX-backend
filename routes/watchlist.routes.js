const express = require('express');
const { protect } = require('../middlewares/auth.middleware');
const { validate } = require('../middlewares/validate.middleware');
const { mediaParamsSchema } = require('../validators/schemas');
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
router.get('/check/:mediaType/:tmdbId', validate({ params: mediaParamsSchema }), checkInWatchlist);
router.post('/:mediaType/:tmdbId', validate({ params: mediaParamsSchema }), addToWatchlist);
router.delete('/:mediaType/:tmdbId', validate({ params: mediaParamsSchema }), removeFromWatchlist);

module.exports = router;
