const https = require('https');
const axios = require('axios');
const { redis } = require('../db/redis');
const Genre = require('../models/genre.model');

const TMDB_BASE_URL = 'https://api.themoviedb.org/3';
const CACHE_TTL_SHORT = 300; // 5 minutes
const CACHE_TTL_TOP_250 = 1800; // 30 minutes
const CACHE_TTL_LONG = 86400; // 24 hours
const TOP_RATED_MAX = 250;
const TMDB_PAGE_SIZE = 20;
const TOP_RATED_MAX_PAGES = Math.ceil(TOP_RATED_MAX / TMDB_PAGE_SIZE);

const IMAGE_CONFIG = {
  baseUrl: 'https://image.tmdb.org/t/p',
  posterSizes: { small: 'w342', medium: 'w500', large: 'w780', original: 'original' },
  backdropSizes: { small: 'w780', medium: 'w1280', original: 'original' },
  profileSizes: { small: 'w185', medium: 'h632', original: 'original' },
  stillSizes: { small: 'w300', medium: 'w780', original: 'original' },
};

const tmdbClient = axios.create({
  baseURL: TMDB_BASE_URL,
  timeout: 10000,
  httpsAgent: new https.Agent({ family: 4 }),
});

const buildImageUrl = (filePath, size = 'w500') =>
  filePath ? `${IMAGE_CONFIG.baseUrl}/${size}${filePath}` : null;

const getAuthConfig = (params = {}) => {
  const token = process.env.TMDB_READ_ACCESS_TOKEN;
  const apiKey = process.env.TMDB_API_KEY;

  if (token) {
    return {
      headers: { Authorization: `Bearer ${token}` },
      params,
    };
  }

  if (apiKey) {
    return {
      params: { ...params, api_key: apiKey },
    };
  }

  throw new Error('TMDB_READ_ACCESS_TOKEN or TMDB_API_KEY must be configured in .env');
};

const buildCacheKey = (prefix, params = {}) => {
  const sortedEntries = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== '')
    .sort(([a], [b]) => a.localeCompare(b));
  return `tmdb:${prefix}:${JSON.stringify(sortedEntries)}`;
};

const withCache = async (cacheKey, ttl, fetcher) => {
  if (ttl > 0 && redis.status === 'ready') {
    try {
      const cached = await redis.get(cacheKey);
      if (cached) return JSON.parse(cached);
    } catch {
      // Fall through to TMDB API on cache read failure
    }
  }

  const result = await fetcher();

  if (ttl > 0 && redis.status === 'ready') {
    try {
      await redis.set(cacheKey, JSON.stringify(result), 'EX', ttl);
    } catch {
      // Ignore cache write errors
    }
  }

  return result;
};

const tmdbGet = async (endpoint, params = {}) => {
  const { data } = await tmdbClient.get(endpoint, getAuthConfig(params));
  return data;
};

const genreMaps = {
  movie: new Map(),
  tv: new Map(),
};
let genreLoadPromise = null;

const populateGenreMaps = (docs = []) => {
  genreMaps.movie.clear();
  genreMaps.tv.clear();
  for (const doc of docs) {
    if (genreMaps[doc.mediaType]) {
      genreMaps[doc.mediaType].set(doc.tmdbId, doc.name);
    }
  }
};

const syncGenresFromTmdb = async () => {
  const [movieData, tvData] = await Promise.all([
    tmdbGet('/genre/movie/list'),
    tmdbGet('/genre/tv/list'),
  ]);

  const docs = [
    ...(movieData.genres || []).map((g) => ({ tmdbId: g.id, name: g.name, mediaType: 'movie' })),
    ...(tvData.genres || []).map((g) => ({ tmdbId: g.id, name: g.name, mediaType: 'tv' })),
  ];

  if (docs.length > 0) {
    await Genre.bulkWrite(
      docs.map((doc) => ({
        updateOne: {
          filter: { tmdbId: doc.tmdbId, mediaType: doc.mediaType },
          update: { $set: { name: doc.name } },
          upsert: true,
        },
      }))
    );
    populateGenreMaps(docs);
  }

  return docs;
};

const ensureGenresLoaded = async () => {
  if (genreMaps.movie.size > 0 || genreMaps.tv.size > 0) {
    return;
  }

  if (!genreLoadPromise) {
    genreLoadPromise = (async () => {
      const existing = await Genre.find().lean();
      if (existing.length > 0) {
        populateGenreMaps(existing);
      } else {
        await syncGenresFromTmdb();
      }
    })().finally(() => {
      genreLoadPromise = null;
    });
  }

  await genreLoadPromise;
};

const resolveGenres = (genreIds = [], mediaType = 'movie') => {
  const primaryMap = genreMaps[mediaType] || genreMaps.movie;
  const fallbackMap = mediaType === 'tv' ? genreMaps.movie : genreMaps.tv;

  return (genreIds || [])
    .map((id) => {
      const name = primaryMap.get(id) || fallbackMap.get(id);
      return name ? { id, name } : null;
    })
    .filter(Boolean);
};

const formatCard = (item, fallbackMediaType = 'movie') => {
  const mediaType = item.media_type || fallbackMediaType;
  const releaseDate = item.release_date || item.first_air_date || '';
  const genres = Array.isArray(item.genres)
    ? item.genres
    : resolveGenres(item.genre_ids, mediaType);

  return {
    id: item.id,
    mediaType,
    name: item.title || item.name || '',
    rating: Number((item.vote_average || 0).toFixed(1)),
    year: releaseDate ? releaseDate.slice(0, 4) : null,
    genres,
    poster: buildImageUrl(item.poster_path, IMAGE_CONFIG.posterSizes.medium),
    backdrop: buildImageUrl(item.backdrop_path, IMAGE_CONFIG.backdropSizes.small),
  };
};

const formatListResponse = (data, fallbackMediaType) => ({
  page: data.page || 1,
  totalPages: data.total_pages || 1,
  totalResults: data.total_results || 0,
  results: (data.results || [])
    .filter((item) => (item.media_type ? item.media_type === 'movie' || item.media_type === 'tv' : true))
    .map((item) => formatCard(item, fallbackMediaType)),
});

const formatPersonSummary = (person) => ({
  id: person.id,
  name: person.name,
  department: person.known_for_department || null,
  profile: buildImageUrl(person.profile_path, IMAGE_CONFIG.profileSizes.small),
});

const getTopRated = async ({ mediaType = 'movie', page = 1, limit, all = false } = {}) => {
  await ensureGenresLoaded();

  if (all || limit === TOP_RATED_MAX) {
    return withCache(
      buildCacheKey(`top-rated:${mediaType}:all-250`),
      CACHE_TTL_TOP_250,
      async () => {
        const pageNumbers = Array.from({ length: TOP_RATED_MAX_PAGES }, (_, idx) => idx + 1);
        const pages = await Promise.all(
          pageNumbers.map((p) => tmdbGet(`/${mediaType}/top_rated`, { page: p }))
        );

        const results = pages
          .flatMap((p) => p.results || [])
          .slice(0, TOP_RATED_MAX)
          .map((item, idx) => ({
            rank: idx + 1,
            ...formatCard(item, mediaType),
          }));

        return {
          page: 1,
          totalPages: 1,
          totalResults: results.length,
          results,
        };
      }
    );
  }

  if (page > TOP_RATED_MAX_PAGES) {
    return {
      page,
      totalPages: TOP_RATED_MAX_PAGES,
      totalResults: TOP_RATED_MAX,
      results: [],
    };
  }

  const pageData = await withCache(
    buildCacheKey(`top-rated:${mediaType}`, { page }),
    CACHE_TTL_SHORT,
    async () => {
      const data = await tmdbGet(`/${mediaType}/top_rated`, { page });
      return {
        page: data.page || page,
        totalResults: Math.min(data.total_results || TOP_RATED_MAX, TOP_RATED_MAX),
        items: (data.results || []).map((item) => formatCard(item, mediaType)),
      };
    }
  );

  const startIndex = (page - 1) * TMDB_PAGE_SIZE;
  const remainingUnderCap = Math.max(0, TOP_RATED_MAX - startIndex);
  const maxForPage = limit ? Math.min(limit, remainingUnderCap) : Math.min(TMDB_PAGE_SIZE, remainingUnderCap);

  const results = pageData.items.slice(0, maxForPage).map((card, idx) => ({
    rank: startIndex + idx + 1,
    ...card,
  }));

  return {
    page: pageData.page,
    totalPages: TOP_RATED_MAX_PAGES,
    totalResults: pageData.totalResults,
    results,
  };
};

const getTrending = async ({ mediaType = 'all', timeWindow = 'day', page = 1 } = {}) => {
  await ensureGenresLoaded();
  return withCache(
    buildCacheKey(`trending:${mediaType}:${timeWindow}`, { page }),
    CACHE_TTL_SHORT,
    async () => {
      const data = await tmdbGet(`/trending/${mediaType}/${timeWindow}`, { page });
      return formatListResponse(data, mediaType === 'all' ? undefined : mediaType);
    }
  );
};

const getPopularThisWeek = ({ mediaType = 'all', page = 1 } = {}) =>
  getTrending({ mediaType, timeWindow: 'week', page });

// Placeholder feed until the ML recommendation model is integrated
const getForYou = async ({ page = 1 } = {}) => {
  await ensureGenresLoaded();
  return withCache(buildCacheKey('for-you', { page }), CACHE_TTL_SHORT, async () => {
    const [movies, series] = await Promise.all([
      tmdbGet('/movie/popular', { page }),
      tmdbGet('/tv/popular', { page }),
    ]);

    const combined = [
      ...(movies.results || []).map((m) => formatCard(m, 'movie')),
      ...(series.results || []).map((s) => formatCard(s, 'tv')),
    ].sort((a, b) => b.rating - a.rating);

    return {
      page,
      source: 'fallback_popular',
      results: combined,
    };
  });
};

const searchExplore = async ({ query, page = 1 } = {}) => {
  await ensureGenresLoaded();
  const data = await tmdbGet('/search/multi', { query, page, include_adult: false });
  const rawResults = data.results || [];

  const cards = [];
  const seenCardKeys = new Set();
  const people = [];

  for (const item of rawResults) {
    if (item.media_type === 'movie' || item.media_type === 'tv') {
      const key = `${item.media_type}:${item.id}`;
      if (!seenCardKeys.has(key)) {
        seenCardKeys.add(key);
        cards.push(formatCard(item, item.media_type));
      }
    } else if (item.media_type === 'person') {
      const knownForCards = (item.known_for || [])
        .filter((kf) => kf.media_type === 'movie' || kf.media_type === 'tv')
        .map((kf) => formatCard(kf, kf.media_type));

      for (const kfCard of knownForCards) {
        const key = `${kfCard.mediaType}:${kfCard.id}`;
        if (!seenCardKeys.has(key)) {
          seenCardKeys.add(key);
          cards.push(kfCard);
        }
      }

      people.push({
        ...formatPersonSummary(item),
        knownFor: knownForCards,
      });
    }
  }

  return {
    page: data.page || 1,
    totalPages: data.total_pages || 1,
    totalResults: data.total_results || 0,
    results: cards,
    people,
  };
};

const getPersonDetails = async ({ id }) => {
  await ensureGenresLoaded();
  const data = await tmdbGet(`/person/${id}`, {
    append_to_response: 'combined_credits',
  });

  const seen = new Set();
  const castCredits = (data.combined_credits?.cast || [])
    .filter((item) => item.media_type === 'movie' || item.media_type === 'tv')
    .filter((item) => {
      const key = `${item.media_type}:${item.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
    .map((item) => formatCard(item, item.media_type));

  const directorSeen = new Set();
  const directedCredits = (data.combined_credits?.crew || [])
    .filter(
      (item) =>
        (item.media_type === 'movie' || item.media_type === 'tv') && item.job === 'Director'
    )
    .filter((item) => {
      const key = `${item.media_type}:${item.id}`;
      if (directorSeen.has(key)) return false;
      directorSeen.add(key);
      return true;
    })
    .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
    .map((item) => formatCard(item, item.media_type));

  return {
    ...formatPersonSummary(data),
    biography: data.biography || '',
    birthday: data.birthday || null,
    placeOfBirth: data.place_of_birth || null,
    actedIn: castCredits,
    directed: directedCredits,
  };
};

const discoverMedia = async ({
  mediaType = 'movie',
  page = 1,
  sortBy = 'popularity.desc',
  genre,
  year,
  minRating,
  maxRating,
  language,
} = {}) => {
  const params = {
    page,
    sort_by: sortBy,
    include_adult: false,
  };

  if (genre) params.with_genres = genre;
  if (minRating !== undefined && minRating !== '') params['vote_average.gte'] = minRating;
  if (maxRating !== undefined && maxRating !== '') params['vote_average.lte'] = maxRating;
  if (language) params.with_original_language = language;
  if (year) {
    if (mediaType === 'tv') {
      params.first_air_date_year = year;
    } else {
      params.primary_release_year = year;
    }
  }

  await ensureGenresLoaded();
  const data = await tmdbGet(`/discover/${mediaType}`, params);
  return formatListResponse(data, mediaType);
};

const getGenres = async ({ mediaType = 'movie' } = {}) => {
  await ensureGenresLoaded();
  const docs = await Genre.find({ mediaType }).sort({ name: 1 }).lean();
  return {
    genres: docs.map((doc) => ({ id: doc.tmdbId, name: doc.name })),
  };
};

const extractDirectors = (data, mediaType) => {
  const crewDirectors = (data.credits?.crew || []).filter((member) => member.job === 'Director');
  const creators = mediaType === 'tv' ? data.created_by || [] : [];

  const unique = new Map();
  for (const person of [...crewDirectors, ...creators]) {
    if (!unique.has(person.id)) {
      unique.set(person.id, {
        id: person.id,
        name: person.name,
        profile: buildImageUrl(person.profile_path, IMAGE_CONFIG.profileSizes.small),
      });
    }
  }
  return Array.from(unique.values());
};

const getMediaDetails = async ({ mediaType = 'movie', id }) => {
  await ensureGenresLoaded();
  return withCache(buildCacheKey(`details:${mediaType}:${id}`), CACHE_TTL_SHORT, async () => {
    const data = await tmdbGet(`/${mediaType}/${id}`, {
      append_to_response: 'credits,videos,similar',
    });

    const launchDate = data.release_date || data.first_air_date || '';
    const actors = (data.credits?.cast || []).slice(0, 20).map((actor) => ({
      id: actor.id,
      name: actor.name,
      character: actor.character || null,
      profile: buildImageUrl(actor.profile_path, IMAGE_CONFIG.profileSizes.small),
    }));

    const trailers = (data.videos?.results || [])
      .filter((v) => v.site === 'YouTube' && (v.type === 'Trailer' || v.type === 'Teaser'))
      .map((v) => ({
        id: v.id,
        key: v.key,
        name: v.name,
        type: v.type,
        url: `https://www.youtube.com/watch?v=${v.key}`,
      }));

    const base = {
      id: data.id,
      mediaType,
      name: data.title || data.name || '',
      tagline: data.tagline || null,
      rating: Number((data.vote_average || 0).toFixed(1)),
      voteCount: data.vote_count || 0,
      overview: data.overview || '',
      genres: data.genres || [],
      launchYear: launchDate ? launchDate.slice(0, 4) : null,
      releaseDate: launchDate || null,
      poster: buildImageUrl(data.poster_path, IMAGE_CONFIG.posterSizes.medium),
      posterLarge: buildImageUrl(data.poster_path, IMAGE_CONFIG.posterSizes.large),
      backdrop: buildImageUrl(data.backdrop_path, IMAGE_CONFIG.backdropSizes.medium),
      actors,
      directors: extractDirectors(data, mediaType),
      trailers,
      similar: (data.similar?.results || []).slice(0, 12).map((item) => formatCard(item, mediaType)),
    };

    if (mediaType === 'movie') {
      return {
        ...base,
        runtime: data.runtime || null,
      };
    }

    return {
      ...base,
      status: data.status || null,
      isOngoing: Boolean(data.in_production),
      lastAirDate: data.last_air_date || null,
      totalSeasons: data.number_of_seasons || 0,
      totalEpisodes: data.number_of_episodes || 0,
      seasons: (data.seasons || []).map((season) => ({
        id: season.id,
        seasonNumber: season.season_number,
        name: season.name,
        episodeCount: season.episode_count,
        airDate: season.air_date || null,
        poster: buildImageUrl(season.poster_path, IMAGE_CONFIG.posterSizes.small),
      })),
    };
  });
};

const getRawSeason = ({ id, seasonNumber }) =>
  tmdbGet(`/tv/${id}/season/${seasonNumber}`);

const getSeasonEpisodes = ({ id, seasonNumber }) =>
  withCache(buildCacheKey(`season:${id}:${seasonNumber}`), CACHE_TTL_SHORT, async () => {
    const data = await tmdbGet(`/tv/${id}/season/${seasonNumber}`);

    return {
      id: data.id,
      seasonNumber: data.season_number,
      name: data.name,
      airDate: data.air_date || null,
      poster: buildImageUrl(data.poster_path, IMAGE_CONFIG.posterSizes.small),
      episodes: (data.episodes || []).map((ep) => ({
        id: ep.id,
        episodeNumber: ep.episode_number,
        name: ep.name,
        rating: Number((ep.vote_average || 0).toFixed(1)),
      })),
    };
  });

const getEpisodeDetails = async ({ id, seasonNumber, episodeNumber }) => {
  const data = await tmdbGet(`/tv/${id}/season/${seasonNumber}/episode/${episodeNumber}`, {
    append_to_response: 'credits',
  });

  return {
    id: data.id,
    seasonNumber: data.season_number,
    episodeNumber: data.episode_number,
    name: data.name,
    rating: Number((data.vote_average || 0).toFixed(1)),
    voteCount: data.vote_count || 0,
    overview: data.overview || '',
    airDate: data.air_date || null,
    runtime: data.runtime || null,
    still: buildImageUrl(data.still_path, IMAGE_CONFIG.stillSizes.medium),
    guestStars: (data.guest_stars || []).map((star) => ({
      id: star.id,
      name: star.name,
      character: star.character || null,
      profile: buildImageUrl(star.profile_path, IMAGE_CONFIG.profileSizes.small),
    })),
    directors: (data.crew || [])
      .filter((member) => member.job === 'Director')
      .map((member) => ({
        id: member.id,
        name: member.name,
        profile: buildImageUrl(member.profile_path, IMAGE_CONFIG.profileSizes.small),
      })),
  };
};

const getImageConfig = () =>
  withCache(buildCacheKey('image-config'), CACHE_TTL_LONG, async () => {
    const tmdbConfig = await tmdbGet('/configuration');
    return {
      ...IMAGE_CONFIG,
      tmdbImages: tmdbConfig.images || null,
    };
  });

module.exports = {
  IMAGE_CONFIG,
  ensureGenresLoaded,
  syncGenresFromTmdb,
  getTopRated,
  getTrending,
  getPopularThisWeek,
  getForYou,
  searchExplore,
  getPersonDetails,
  discoverMedia,
  getGenres,
  getMediaDetails,
  getRawSeason,
  getSeasonEpisodes,
  getEpisodeDetails,
  getImageConfig,
};
