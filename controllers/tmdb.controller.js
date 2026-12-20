const tmdbService = require('../services/tmdb.service');

const MEDIA_TYPES = new Set(['movie', 'tv']);
const TRENDING_TYPES = new Set(['all', 'movie', 'tv']);
const TIME_WINDOWS = new Set(['day', 'week']);

const parsePage = (rawPage) => {
  const page = Number(rawPage);
  return Number.isInteger(page) && page >= 1 ? page : 1;
};

const isDigits = (value) => /^\d+$/.test(String(value));

const handleTmdbError = (res, error) => {
  if (error.response) {
    const upstreamStatus = error.response.status;
    const message = error.response.data?.status_message || 'TMDB request failed';

    if (upstreamStatus === 404) {
      return res.status(404).json({ message });
    }
    if (upstreamStatus === 429) {
      return res.status(429).json({ message: 'TMDB rate limit exceeded. Please try again shortly.' });
    }
    if (upstreamStatus === 401 || upstreamStatus === 403 || upstreamStatus >= 500) {
      return res.status(502).json({
        message: 'Upstream TMDB service error',
        upstreamStatus,
      });
    }
    return res.status(400).json({ message });
  }

  if (error.code === 'ECONNABORTED') {
    console.error('TMDB timeout:', error.message);
    return res.status(504).json({ message: 'TMDB request timed out', code: error.code });
  }

  if (error.request) {
    console.error('TMDB network error:', error.code, error.message);
    return res.status(502).json({
      message: 'Unable to reach TMDB service',
      ...(process.env.NODE_ENV !== 'production' && {
        code: error.code,
        detail: error.message,
      }),
    });
  }

  return res.status(500).json({ message: error.message || 'Internal server error' });
};

const fetchTopRated = async (req, res) => {
  try {
    const mediaType = req.query.mediaType || 'movie';
    if (!MEDIA_TYPES.has(mediaType)) {
      return res.status(400).json({ message: 'mediaType must be movie or tv' });
    }

    const all = req.query.all === 'true';
    let limit;
    if (req.query.limit !== undefined) {
      limit = Number(req.query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 250) {
        return res.status(400).json({ message: 'limit must be an integer between 1 and 250' });
      }
    }

    const data = await tmdbService.getTopRated({
      mediaType,
      page: parsePage(req.query.page),
      limit,
      all,
    });
    return res.status(200).json(data);
  } catch (error) {
    return handleTmdbError(res, error);
  }
};

const fetchTrending = async (req, res) => {
  try {
    const mediaType = req.query.mediaType || 'all';
    const timeWindow = req.query.timeWindow || 'day';

    if (!TRENDING_TYPES.has(mediaType)) {
      return res.status(400).json({ message: 'mediaType must be all, movie, or tv' });
    }
    if (!TIME_WINDOWS.has(timeWindow)) {
      return res.status(400).json({ message: 'timeWindow must be day or week' });
    }

    const data = await tmdbService.getTrending({
      mediaType,
      timeWindow,
      page: parsePage(req.query.page),
    });
    return res.status(200).json(data);
  } catch (error) {
    return handleTmdbError(res, error);
  }
};

const fetchPopularThisWeek = async (req, res) => {
  try {
    const mediaType = req.query.mediaType || 'all';
    if (!TRENDING_TYPES.has(mediaType)) {
      return res.status(400).json({ message: 'mediaType must be all, movie, or tv' });
    }

    const data = await tmdbService.getPopularThisWeek({
      mediaType,
      page: parsePage(req.query.page),
    });
    return res.status(200).json(data);
  } catch (error) {
    return handleTmdbError(res, error);
  }
};

const fetchForYou = async (req, res) => {
  try {
    const data = await tmdbService.getForYou({
      page: parsePage(req.query.page),
    });
    return res.status(200).json(data);
  } catch (error) {
    return handleTmdbError(res, error);
  }
};

const fetchSearch = async (req, res) => {
  try {
    const query = typeof req.query.query === 'string' ? req.query.query.trim() : '';
    if (!query) {
      return res.status(400).json({ message: 'query parameter is required' });
    }

    const rawPages = parseInt(req.query.pages, 10);
    const pages = Number.isInteger(rawPages) ? Math.min(3, Math.max(1, rawPages)) : 1;

    const data = await tmdbService.searchExplore({
      query,
      page: parsePage(req.query.page),
      pages,
    });
    return res.status(200).json(data);
  } catch (error) {
    return handleTmdbError(res, error);
  }
};

const fetchPersonDetails = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isDigits(id)) {
      return res.status(400).json({ message: 'Valid numeric person id is required' });
    }

    const data = await tmdbService.getPersonDetails({ id });
    return res.status(200).json(data);
  } catch (error) {
    return handleTmdbError(res, error);
  }
};

const fetchDiscover = async (req, res) => {
  try {
    const mediaType = req.query.mediaType || 'all';
    if (!TRENDING_TYPES.has(mediaType)) {
      return res.status(400).json({ message: 'mediaType must be all, movie, or tv' });
    }

    const data = await tmdbService.discoverMedia({
      mediaType,
      page: parsePage(req.query.page),
      sortBy: req.query.sortBy,
      genre: req.query.genre,
      keyword: req.query.keyword,
      year: req.query.year,
      minRating: req.query.minRating,
      maxRating: req.query.maxRating,
      minVotes: req.query.minVotes,
      language: req.query.language,
    });
    return res.status(200).json(data);
  } catch (error) {
    return handleTmdbError(res, error);
  }
};

const fetchGenres = async (req, res) => {
  try {
    const mediaType = req.query.mediaType || 'all';
    if (!TRENDING_TYPES.has(mediaType)) {
      return res.status(400).json({ message: 'mediaType must be all, movie, or tv' });
    }

    const data = await tmdbService.getGenres({ mediaType });
    return res.status(200).json(data);
  } catch (error) {
    return handleTmdbError(res, error);
  }
};

const fetchMediaDetails = async (req, res) => {
  try {
    const { mediaType, id } = req.params;
    if (!MEDIA_TYPES.has(mediaType)) {
      return res.status(400).json({ message: 'mediaType must be movie or tv' });
    }
    if (!isDigits(id)) {
      return res.status(400).json({ message: 'Valid numeric TMDB id is required' });
    }

    const rawRegion = typeof req.query.region === 'string' ? req.query.region.trim().toUpperCase() : '';
    const region = /^[A-Z]{2}$/.test(rawRegion) ? rawRegion : 'IN';

    const data = await tmdbService.getMediaDetails({ mediaType, id, region });
    return res.status(200).json(data);
  } catch (error) {
    return handleTmdbError(res, error);
  }
};

const fetchSeasonEpisodes = async (req, res) => {
  try {
    const { id, seasonNumber } = req.params;
    if (!isDigits(id) || !isDigits(seasonNumber)) {
      return res.status(400).json({ message: 'Valid numeric series id and seasonNumber are required' });
    }

    const data = await tmdbService.getSeasonEpisodes({ id, seasonNumber });
    return res.status(200).json(data);
  } catch (error) {
    return handleTmdbError(res, error);
  }
};

const fetchEpisodeDetails = async (req, res) => {
  try {
    const { id, seasonNumber, episodeNumber } = req.params;
    if (!isDigits(id) || !isDigits(seasonNumber) || !isDigits(episodeNumber)) {
      return res.status(400).json({
        message: 'Valid numeric series id, seasonNumber, and episodeNumber are required',
      });
    }

    const data = await tmdbService.getEpisodeDetails({ id, seasonNumber, episodeNumber });
    return res.status(200).json(data);
  } catch (error) {
    return handleTmdbError(res, error);
  }
};

const fetchImageConfig = async (req, res) => {
  try {
    const data = await tmdbService.getImageConfig();
    return res.status(200).json(data);
  } catch (error) {
    return handleTmdbError(res, error);
  }
};

const fetchSpotlight = async (req, res) => {
  try {
    const data = await tmdbService.getSpotlight();
    return res.status(200).json(data);
  } catch (error) {
    return handleTmdbError(res, error);
  }
};

module.exports = {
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
};
