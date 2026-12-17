const express = require('express');
const {
  fetchTopRated,
  fetchTrending,
  fetchPopularThisWeek,
  fetchForYou,
  fetchSearch,
  fetchPersonDetails,
  fetchDiscover,
  fetchGenres,
  fetchMediaDetails,
  fetchSeasonEpisodes,
  fetchEpisodeDetails,
  fetchImageConfig,
  fetchSpotlight,
} = require('../controllers/tmdb.controller');

const router = express.Router();

// Config & Explore page endpoints
router.get('/config/images', fetchImageConfig);
router.get('/spotlight', fetchSpotlight);
router.get('/top-rated', fetchTopRated);
router.get('/trending', fetchTrending);
router.get('/popular-week', fetchPopularThisWeek);
router.get('/for-you', fetchForYou);
router.get('/search', fetchSearch);
router.get('/discover', fetchDiscover);
router.get('/genres', fetchGenres);

// Actor / Director credits
router.get('/person/:id', fetchPersonDetails);

// TV Season episodes list (name & rating) and single episode details (full info on click)
router.get('/tv/:id/season/:seasonNumber/episode/:episodeNumber', fetchEpisodeDetails);
router.get('/tv/:id/season/:seasonNumber', fetchSeasonEpisodes);

// Movie / TV Series detail page
router.get('/:mediaType/:id', fetchMediaDetails);

module.exports = router;
