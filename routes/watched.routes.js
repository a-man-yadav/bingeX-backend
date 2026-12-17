const express = require('express');
const { protect } = require('../middlewares/auth.middleware');
const {
  markMovieWatched,
  markEpisodeWatched,
  markSeasonWatched,
  unmarkEpisodeWatched,
  unmarkWatched,
  getWatchedList,
  getWatchedStatus,
  getContinueWatching,
} = require('../controllers/watched.controller');

const router = express.Router();

router.use(protect);

router.get('/', getWatchedList);
router.get('/continue-watching', getContinueWatching);
router.get('/:mediaType/:tmdbId', getWatchedStatus);
router.post('/movie/:tmdbId', markMovieWatched);
router.post('/tv/:tmdbId/season/:seasonNumber/episode/:episodeNumber', markEpisodeWatched);
router.post('/tv/:tmdbId/season/:seasonNumber', markSeasonWatched);
router.delete('/tv/:tmdbId/season/:seasonNumber/episode/:episodeNumber', unmarkEpisodeWatched);
router.delete('/:mediaType/:tmdbId', unmarkWatched);

module.exports = router;
