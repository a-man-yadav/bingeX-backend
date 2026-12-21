const express = require('express');
const { protect } = require('../middlewares/auth.middleware');
const { validate } = require('../middlewares/validate.middleware');
const {
  mediaParamsSchema,
  movieIdParamSchema,
  seasonParamSchema,
  episodeParamSchema,
  watchedRatingBodySchema,
} = require('../validators/schemas');
const {
  markMovieWatched,
  markEpisodeWatched,
  markSeasonWatched,
  unmarkEpisodeWatched,
  unmarkWatched,
  getWatchedList,
  getWatchedStatus,
  getContinueWatching,
  getSeriesProgress,
} = require('../controllers/watched.controller');

const router = express.Router();

router.use(protect);

router.get('/', getWatchedList);
router.get('/continue-watching', getContinueWatching);
router.get('/progress', getSeriesProgress);
router.get('/:mediaType/:tmdbId', validate({ params: mediaParamsSchema }), getWatchedStatus);
router.post(
  '/movie/:tmdbId',
  validate({ params: movieIdParamSchema, body: watchedRatingBodySchema }),
  markMovieWatched
);
router.post(
  '/tv/:tmdbId/season/:seasonNumber/episode/:episodeNumber',
  validate({ params: episodeParamSchema, body: watchedRatingBodySchema }),
  markEpisodeWatched
);
router.post(
  '/tv/:tmdbId/season/:seasonNumber',
  validate({ params: seasonParamSchema }),
  markSeasonWatched
);
router.delete(
  '/tv/:tmdbId/season/:seasonNumber/episode/:episodeNumber',
  validate({ params: episodeParamSchema }),
  unmarkEpisodeWatched
);
router.delete('/:mediaType/:tmdbId', validate({ params: mediaParamsSchema }), unmarkWatched);

module.exports = router;
