const https = require('https');
const axios = require('axios');
const { redis } = require('../db/redis');
const Genre = require('../models/genre.model');
const { correctSearchQuery } = require('./ai.service');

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
  timeout: 12000,
  httpsAgent: new https.Agent({
    family: 4,
    keepAlive: true,
    maxSockets: 6,
  }),
});

const RETRYABLE_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EPIPE', 'EAI_AGAIN']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  const redisReady = ttl > 0 && redis.status === 'ready';
  const staleKey = `${cacheKey}:stale`;

  if (redisReady) {
    try {
      const cached = await redis.get(cacheKey);
      if (cached) return JSON.parse(cached);
    } catch {
      // Fall through to TMDB API on cache read failure
    }
  }

  try {
    const result = await fetcher();

    if (redis.status === 'ready' && ttl > 0) {
      const serialized = JSON.stringify(result);
      await Promise.allSettled([
        redis.set(cacheKey, serialized, 'EX', ttl),
        redis.set(staleKey, serialized, 'EX', CACHE_TTL_LONG),
      ]);
    }

    return result;
  } catch (error) {
    const isTransientFailure =
      !error.response || error.response.status >= 500 || error.response.status === 429;
    if (isTransientFailure && redis.status === 'ready' && ttl > 0) {
      try {
        const stale = await redis.get(staleKey);
        if (stale) {
          console.warn(`Upstream TMDB failed for ${cacheKey}, serving stale cache`);
          return JSON.parse(stale);
        }
      } catch {
        // Ignore stale cache read failure
      }
    }
    throw error;
  }
};

const tmdbGet = async (endpoint, params = {}, retries = 2) => {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const { data } = await tmdbClient.get(endpoint, getAuthConfig(params));
      return data;
    } catch (error) {
      const shouldRetry = !error.response && RETRYABLE_CODES.has(error.code) && attempt < retries;
      if (!shouldRetry) throw error;
      await sleep(250 * (attempt + 1));
    }
  }
  return null;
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
    overview: item.overview || '',
    rating: Number((item.vote_average || 0).toFixed(1)),
    year: releaseDate ? releaseDate.slice(0, 4) : null,
    genres,
    poster: buildImageUrl(item.poster_path, IMAGE_CONFIG.posterSizes.small),
    backdrop: buildImageUrl(item.backdrop_path, IMAGE_CONFIG.backdropSizes.small),
    backdropLarge: buildImageUrl(item.backdrop_path, IMAGE_CONFIG.backdropSizes.medium),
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
      buildCacheKey(`top-rated:v2:${mediaType}:all-250`),
      CACHE_TTL_TOP_250,
      async () => {
        const pageNumbers = Array.from({ length: TOP_RATED_MAX_PAGES + 1 }, (_, idx) => idx + 1);
        const pages = await Promise.all(
          pageNumbers.map((p) => tmdbGet(`/${mediaType}/top_rated`, { page: p }))
        );

        const seenIds = new Set();
        const uniqueItems = [];
        for (const item of pages.flatMap((p) => p.results || [])) {
          if (!item?.id || seenIds.has(item.id)) continue;
          seenIds.add(item.id);
          uniqueItems.push(item);
          if (uniqueItems.length >= TOP_RATED_MAX) break;
        }

        const results = uniqueItems.map((item, idx) => ({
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

const levenshteinDistance = (a = '', b = '') => {
  const s = String(a);
  const t = String(b);
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;

  const dp = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i += 1) {
    let prev = i - 1;
    dp[0] = i;
    for (let j = 1; j <= t.length; j += 1) {
      const temp = dp[j];
      if (s[i - 1] === t[j - 1]) {
        dp[j] = prev;
      } else {
        dp[j] = Math.min(prev, dp[j], dp[j - 1]) + 1;
      }
      prev = temp;
    }
  }
  return dp[t.length];
};

const normalizeSearchText = (str = '') =>
  String(str)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const similarityScore = (queryStr, targetStr) => {
  const q = normalizeSearchText(queryStr);
  const t = normalizeSearchText(targetStr);
  if (!q || !t) return 0;
  if (t === q) return 100;
  if (t.startsWith(q)) return 90;
  if (t.includes(q)) return 80;

  const qWords = q.split(' ').filter((w) => w.length >= 2);
  if (qWords.length > 1 && qWords.every((w) => t.includes(w))) return 72;

  const maxLen = Math.max(q.length, t.length);
  const dist = levenshteinDistance(q, t.slice(0, Math.min(t.length, q.length + 4)));
  const ratio = Math.max(0, 1 - dist / Math.max(1, maxLen));
  return Math.round(ratio * 65);
};

const GENRE_SEARCH_ALIASES = [
  { keys: ['sci fi', 'scifi', 'science fiction'], label: 'Sci-Fi', genre: 878, tvGenre: 10765 },
  { keys: ['superhero', 'superheroes', 'super hero'], label: 'Superhero', keyword: 9715, mediaType: 'movie' },
  { keys: ['sitcom', 'sitcoms'], label: 'Sitcoms', keyword: 193171, mediaType: 'tv' },
  { keys: ['anime'], label: 'Anime', genre: 16, language: 'ja' },
  { keys: ['romcom', 'rom com', 'romantic comedy'], label: 'Romance & Comedy', genre: 10749 },
];

const matchGenreQuery = (rawQuery) => {
  const norm = normalizeSearchText(rawQuery);
  if (!norm || norm.length < 3 || norm.split(' ').length > 3) return null;

  const candidates = [];
  for (const alias of GENRE_SEARCH_ALIASES) {
    for (const key of alias.keys) {
      candidates.push({ key, entry: alias });
    }
  }
  for (const [id, name] of genreMaps.movie.entries()) {
    candidates.push({ key: normalizeSearchText(name), entry: { label: name, genre: id, mediaType: 'all' } });
  }
  for (const [id, name] of genreMaps.tv.entries()) {
    const key = normalizeSearchText(name);
    if (!candidates.some((c) => c.key === key)) {
      candidates.push({ key, entry: { label: name, genre: id, mediaType: 'tv' } });
    }
  }

  const exact = candidates.find((c) => c.key === norm);
  if (exact) return exact.entry;

  if (norm.length < 4) return null;
  let best = null;
  let bestDist = Infinity;
  const maxAllowed = norm.length >= 6 ? 2 : 1;

  for (const c of candidates) {
    if (Math.abs(c.key.length - norm.length) > maxAllowed) continue;
    const dist = levenshteinDistance(norm, c.key);
    if (dist <= maxAllowed && dist < bestDist) {
      bestDist = dist;
      best = c.entry;
    }
  }

  return best;
};

const buildTypoCandidateQueries = (rawQuery) => {
  const cleaned = String(rawQuery || '').trim();
  const candidates = [];
  const words = cleaned.split(/\s+/).filter((w) => w.length >= 3);

  if (words.length >= 2) {
    // Try shortest/last intact words too (e.g. "bad" in "breking bad") alongside longest words
    for (const w of words) {
      candidates.push(w);
    }
    const longest = [...words].sort((a, b) => b.length - a.length)[0];
    if (longest && longest.length >= 6) {
      candidates.push(longest.slice(0, Math.ceil(longest.length * 0.72)));
    }
  } else if (cleaned.length >= 5) {
    const p75 = cleaned.slice(0, Math.max(4, Math.ceil(cleaned.length * 0.75)));
    const p60 = cleaned.slice(0, Math.max(4, Math.ceil(cleaned.length * 0.55)));
    if (p75 !== cleaned) candidates.push(p75);
    if (p60 !== p75 && p60 !== cleaned) candidates.push(p60);
  }

  return Array.from(new Set(candidates.map((c) => c.trim()).filter(Boolean)));
};

const spellCorrectWithGroq = (rawQuery) => correctSearchQuery(rawQuery);

const collectMultiSearchResults = (rawResults = []) => {
  const cards = [];
  const seenCardKeys = new Set();
  const people = [];
  const seenPeopleIds = new Set();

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

      if (
        !seenPeopleIds.has(item.id) &&
        (item.profile_path || knownForCards.length > 0)
      ) {
        seenPeopleIds.add(item.id);
        people.push({
          ...formatPersonSummary(item),
          popularity: item.popularity || 0,
          knownFor: knownForCards,
        });
      }
    }
  }

  return { cards, seenCardKeys, people, seenPeopleIds };
};

const searchExplore = async ({ query, page = 1, pages = 1 } = {}) => {
  await ensureGenresLoaded();
  const normalizedQuery = String(query || '').trim().toLowerCase();
  const pageCount = Math.min(3, Math.max(1, Number(pages) || 1));

  return withCache(
    buildCacheKey('search:v5', { query: normalizedQuery, page, pages: pageCount }),
    CACHE_TTL_SHORT,
    async () => {
      const firstPage = await tmdbGet('/search/multi', { query, page, include_adult: false });
      const totalPages = firstPage.total_pages || 1;

      const extraPageNumbers = [];
      for (let p = page + 1; p < page + pageCount && p <= totalPages; p += 1) {
        extraPageNumbers.push(p);
      }

      const extraPages =
        extraPageNumbers.length > 0
          ? await Promise.all(
              extraPageNumbers.map((p) =>
                tmdbGet('/search/multi', { query, page: p, include_adult: false })
              )
            )
          : [];

      const rawResults = [
        ...(firstPage.results || []),
        ...extraPages.flatMap((res) => res.results || []),
      ];

      const { cards, seenCardKeys, people, seenPeopleIds } = collectMultiSearchResults(rawResults);
      let correctedQuery = null;
      let matchedGenre = null;

      // 1. Genre / Alias detection (e.g. "horror", "sci-fi", "horor", "anime")
      if (page === 1) {
        const genreMatch = matchGenreQuery(query);
        if (genreMatch) {
          matchedGenre = genreMatch.label;
          try {
            const discoverResults = await Promise.all([
              discoverMedia({
                mediaType: genreMatch.mediaType || 'movie',
                genre: genreMatch.genre,
                keyword: genreMatch.keyword,
                language: genreMatch.language,
                minVotes: genreMatch.mediaType === 'tv' ? 200 : 500,
                sortBy: 'popularity.desc',
                page: 1,
              }),
              ...(genreMatch.tvGenre
                ? [
                    discoverMedia({
                      mediaType: 'tv',
                      genre: genreMatch.tvGenre,
                      minVotes: 200,
                      sortBy: 'popularity.desc',
                      page: 1,
                    }),
                  ]
                : []),
            ]);

            const genreCards = discoverResults.flatMap((r) => r?.results || []);
            const mergedGenre = [];
            for (const gc of genreCards) {
              const key = `${gc.mediaType}:${gc.id}`;
              if (!seenCardKeys.has(key)) {
                seenCardKeys.add(key);
                mergedGenre.push(gc);
              }
            }
            cards.unshift(...mergedGenre);
          } catch {
            // Keep /search/multi results if discover fallback fails
          }
        }
      }

      // 2. Typo-tolerant fallback when TMDB /search/multi finds too few results
      const hasStrongDirectMatch =
        cards.some((c) => similarityScore(query, c.name) >= 75) ||
        people.some((p) => similarityScore(query, p.name) >= 75);

      if (page === 1 && !matchedGenre && (cards.length < 3 || !hasStrongDirectMatch) && cards.length < 6) {
        let fallbackRaw = [];

        const spellFix = await spellCorrectWithGroq(query);
        if (spellFix) {
          const spellRes = await tmdbGet('/search/multi', {
            query: spellFix,
            page: 1,
            include_adult: false,
          }).catch(() => null);
          if (spellRes?.results?.length > 0) {
            fallbackRaw = spellRes.results;
            correctedQuery = spellFix;
          }
        }

        if (fallbackRaw.length === 0) {
          const typoQueries = buildTypoCandidateQueries(query);
          if (typoQueries.length > 0) {
            const candidateResponses = await Promise.all(
              typoQueries.slice(0, 3).map((q) =>
                tmdbGet('/search/multi', { query: q, page: 1, include_adult: false }).catch(() => ({
                  results: [],
                }))
              )
            );
            fallbackRaw = candidateResponses.flatMap((r) => r.results || []);
          }
        }

        if (fallbackRaw.length > 0) {
          const fallbackCollected = collectMultiSearchResults(fallbackRaw);
          const scoreTarget = correctedQuery || query;
          const rankScore = (item) =>
            similarityScore(scoreTarget, item.name) +
            (item.rating >= 6 ? 25 : item.rating > 0 ? 10 : 0);

          const rankedFallbackCards = fallbackCollected.cards
            .filter((c) => !seenCardKeys.has(`${c.mediaType}:${c.id}`))
            .sort((a, b) => rankScore(b) - rankScore(a));

          for (const fc of rankedFallbackCards) {
            seenCardKeys.add(`${fc.mediaType}:${fc.id}`);
            cards.push(fc);
          }

          cards.sort((a, b) => rankScore(b) - rankScore(a));

          const rankedFallbackPeople = fallbackCollected.people
            .filter((p) => !seenPeopleIds.has(p.id))
            .sort((a, b) => similarityScore(scoreTarget, b.name) - similarityScore(scoreTarget, a.name));

          for (const fp of rankedFallbackPeople) {
            seenPeopleIds.add(fp.id);
            people.push(fp);
          }

          if (!correctedQuery && rankedFallbackCards.length > 0) {
            const bestCard = rankedFallbackCards[0];
            if (similarityScore(query, bestCard.name) >= 45) {
              correctedQuery = bestCard.name;
            }
          }
        }
      }

      people.sort((a, b) => {
        const simDiff =
          similarityScore(correctedQuery || query, b.name) -
          similarityScore(correctedQuery || query, a.name);
        if (Math.abs(simDiff) >= 15) return simDiff;
        return (b.popularity || 0) - (a.popularity || 0);
      });

      // 3. Enrich full search with top matched person's filmography (actors / directors)
      if (page === 1 && pageCount > 1 && people.length > 0) {
        const topPerson = people[0];
        const personSim = similarityScore(correctedQuery || query, topPerson.name);
        if (personSim >= 65 || cards.length < 15) {
          try {
            const personDetails = await getPersonDetails({ id: String(topPerson.id) });
            const personWorks = [
              ...(personDetails.directed || []).slice(0, 8),
              ...(personDetails.actedIn || []).slice(0, 14),
            ];
            for (const work of personWorks) {
              const key = `${work.mediaType}:${work.id}`;
              if (!seenCardKeys.has(key)) {
                seenCardKeys.add(key);
                cards.push(work);
              }
            }
          } catch {
            // Keep existing cards if person credits fetch fails
          }
        }
      }

      return {
        page: firstPage.page || 1,
        totalPages,
        totalResults: Math.max(firstPage.total_results || 0, cards.length),
        results: pageCount > 1 ? cards.slice(0, 60) : cards,
        people: people.slice(0, 12),
        matchedGenre,
        correctedQuery,
      };
    }
  );
};

const getPersonWikipediaUrl = async (wikidataId) => {
  if (!wikidataId || typeof wikidataId !== 'string') return null;
  const cleanId = wikidataId.trim().toUpperCase();
  if (!/^Q\d+$/.test(cleanId)) return null;

  const cacheKey = `wiki:wikidata:${cleanId}`;
  if (redis.status === 'ready') {
    try {
      const cached = await redis.get(cacheKey);
      if (cached === 'NONE') return null;
      if (cached) return cached;
    } catch {
      // Fall through to Wikidata API
    }
  }

  try {
    const { data } = await axios.get('https://www.wikidata.org/w/api.php', {
      params: {
        action: 'wbgetentities',
        ids: cleanId,
        props: 'sitelinks/urls',
        sitefilter: 'enwiki',
        format: 'json',
      },
      headers: {
        'User-Agent': 'BingeX/1.0',
      },
      httpsAgent: new https.Agent({ family: 4 }),
      timeout: 5000,
    });

    const entity = data?.entities?.[cleanId];
    if (!entity || entity.missing !== undefined) return null;

    const wikiUrl = entity.sitelinks?.enwiki?.url || null;
    const validUrl =
      typeof wikiUrl === 'string' && wikiUrl.startsWith('https://en.wikipedia.org/')
        ? wikiUrl
        : null;

    if (redis.status === 'ready') {
      try {
        await redis.set(cacheKey, validUrl || 'NONE', 'EX', CACHE_TTL_LONG);
      } catch {
        // Ignore cache write errors
      }
    }

    return validUrl;
  } catch {
    return null;
  }
};

const getPersonDetails = async ({ id }) => {
  await ensureGenresLoaded();

  const personDetails = await withCache(
    buildCacheKey(`person:v2:${id}`),
    CACHE_TTL_SHORT,
    async () => {
      const data = await tmdbGet(`/person/${id}`, {
        append_to_response: 'combined_credits,external_ids',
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

      const rawImdbId = data.external_ids?.imdb_id || null;
      const imdbId =
        typeof rawImdbId === 'string' && /^nm\d+$/i.test(rawImdbId.trim())
          ? rawImdbId.trim()
          : null;

      return {
        ...formatPersonSummary(data),
        biography: data.biography || '',
        birthday: data.birthday || null,
        placeOfBirth: data.place_of_birth || null,
        wikidataId: data.external_ids?.wikidata_id || null,
        imdbUrl: imdbId ? `https://www.imdb.com/name/${imdbId}/` : null,
        actedIn: castCredits,
        directed: directedCredits,
      };
    }
  );

  const wikipediaUrl = personDetails?.wikidataId
    ? await getPersonWikipediaUrl(personDetails.wikidataId)
    : null;

  return {
    ...personDetails,
    wikipediaUrl,
  };
};

const buildDiscoverParams = ({
  mediaType,
  page,
  sortBy,
  genre,
  keyword,
  year,
  minRating,
  maxRating,
  minVotes,
  language,
}) => {
  const resolvedSort =
    mediaType === 'tv' && sortBy === 'primary_release_date.desc' ? 'first_air_date.desc' : sortBy;

  const params = {
    page,
    sort_by: resolvedSort,
    include_adult: false,
  };

  if (genre) params.with_genres = genre;
  if (keyword) params.with_keywords = keyword;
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

  const parsedMinVotes =
    minVotes !== undefined && minVotes !== '' ? Number(minVotes) : NaN;
  if (Number.isFinite(parsedMinVotes) && parsedMinVotes >= 0) {
    if (parsedMinVotes > 0) params['vote_count.gte'] = parsedMinVotes;
  } else if (!year && resolvedSort !== 'primary_release_date.desc' && (minRating || genre || keyword)) {
    // Filter out obscure titles with only a handful of votes
    params['vote_count.gte'] = mediaType === 'tv' ? 200 : 500;
  }

  return params;
};

const discoverMedia = async ({
  mediaType = 'all',
  page = 1,
  sortBy = 'popularity.desc',
  genre,
  keyword,
  year,
  minRating,
  maxRating,
  minVotes,
  language,
} = {}) => {
  await ensureGenresLoaded();

  return withCache(
    buildCacheKey('discover:v2', {
      mediaType,
      page,
      sortBy,
      genre,
      keyword,
      year,
      minRating,
      maxRating,
      minVotes,
      language,
    }),
    CACHE_TTL_SHORT,
    async () => {
      if (mediaType === 'all') {
        const [movieSettled, tvSettled] = await Promise.allSettled([
          tmdbGet(
            '/discover/movie',
            buildDiscoverParams({
              mediaType: 'movie',
              page,
              sortBy,
              genre,
              keyword,
              year,
              minRating,
              maxRating,
              minVotes,
              language,
            })
          ),
          tmdbGet(
            '/discover/tv',
            buildDiscoverParams({
              mediaType: 'tv',
              page,
              sortBy,
              genre,
              keyword,
              year,
              minRating,
              maxRating,
              minVotes,
              language,
            })
          ),
        ]);

        if (movieSettled.status === 'rejected' && tvSettled.status === 'rejected') {
          throw movieSettled.reason;
        }

        const movieData = movieSettled.status === 'fulfilled' ? movieSettled.value : { results: [] };
        const tvData = tvSettled.status === 'fulfilled' ? tvSettled.value : { results: [] };

        const combined = [
          ...(movieData.results || []).map((item) => ({
            ...formatCard(item, 'movie'),
            _pop: item.popularity || 0,
          })),
          ...(tvData.results || []).map((item) => ({
            ...formatCard(item, 'tv'),
            _pop: item.popularity || 0,
          })),
        ];

        combined.sort((a, b) => {
          if (sortBy === 'vote_average.desc') return b.rating - a.rating;
          if (sortBy === 'primary_release_date.desc') return Number(b.year || 0) - Number(a.year || 0);
          return b._pop - a._pop;
        });

        return {
          page,
          totalPages: Math.max(movieData.total_pages || 1, tvData.total_pages || 1),
          totalResults: (movieData.total_results || 0) + (tvData.total_results || 0),
          results: combined.map(({ _pop, ...card }) => card),
        };
      }

      const data = await tmdbGet(
        `/discover/${mediaType}`,
        buildDiscoverParams({
          mediaType,
          page,
          sortBy,
          genre,
          keyword,
          year,
          minRating,
          maxRating,
          minVotes,
          language,
        })
      );
      return formatListResponse(data, mediaType);
    }
  );
};

const getGenres = async ({ mediaType = 'all' } = {}) => {
  await ensureGenresLoaded();

  if (mediaType === 'all') {
    const docs = await Genre.find().sort({ name: 1 }).lean();
    const seen = new Map();
    for (const doc of docs) {
      if (!seen.has(doc.tmdbId)) {
        seen.set(doc.tmdbId, { id: doc.tmdbId, name: doc.name });
      }
    }
    return { genres: Array.from(seen.values()) };
  }

  const docs = await Genre.find({ mediaType }).sort({ name: 1 }).lean();
  return {
    genres: docs.map((doc) => ({ id: doc.tmdbId, name: doc.name })),
  };
};

const extractDirectors = (data, mediaType) => {
  const crewDirectors = (data.credits?.crew || []).filter((member) => member.job === 'Director');
  const creators = mediaType === 'tv' ? data.created_by || [] : [];

  const unique = new Map();
  for (const person of [...creators, ...crewDirectors]) {
    if (!unique.has(person.id)) {
      unique.set(person.id, {
        id: person.id,
        name: person.name,
        role: person.job || 'Creator',
        profile: buildImageUrl(person.profile_path, IMAGE_CONFIG.profileSizes.small),
      });
    }
  }
  return Array.from(unique.values()).slice(0, 6);
};

const extractProducers = (data) => {
  const crew = data.credits?.crew || [];
  const prioritized = [
    ...crew.filter((member) => member.job === 'Producer'),
    ...crew.filter((member) => member.job === 'Executive Producer'),
  ];

  const unique = new Map();
  for (const person of prioritized) {
    if (!unique.has(person.id)) {
      unique.set(person.id, {
        id: person.id,
        name: person.name,
        role: person.job || 'Producer',
        profile: buildImageUrl(person.profile_path, IMAGE_CONFIG.profileSizes.small),
      });
    }
  }
  return Array.from(unique.values()).slice(0, 6);
};

const sortSeasonsWithSpecialsLast = (seasons = []) =>
  [...seasons].sort((a, b) => {
    if (a.seasonNumber === 0 && b.seasonNumber !== 0) return 1;
    if (b.seasonNumber === 0 && a.seasonNumber !== 0) return -1;
    return a.seasonNumber - b.seasonNumber;
  });

const mapProviderList = (list = []) => {
  const seen = new Set();
  const mapped = [];
  for (const provider of list) {
    if (!provider?.provider_id || seen.has(provider.provider_id)) continue;
    seen.add(provider.provider_id);
    mapped.push({
      id: provider.provider_id,
      name: provider.provider_name,
      logo: provider.logo_path ? `${IMAGE_CONFIG.baseUrl}/w92${provider.logo_path}` : null,
    });
  }
  return mapped;
};

const extractWatchProviders = (watchProvidersData, preferredRegion = 'IN') => {
  const results = watchProvidersData?.results || {};
  const regionCode = results[preferredRegion]
    ? preferredRegion
    : results.US
      ? 'US'
      : Object.keys(results)[0] || null;

  if (!regionCode) {
    return { region: preferredRegion, link: null, stream: [], rent: [], buy: [] };
  }

  const regional = results[regionCode] || {};
  return {
    region: regionCode,
    link: regional.link || null,
    stream: mapProviderList(regional.flatrate),
    rent: mapProviderList(regional.rent),
    buy: mapProviderList(regional.buy),
  };
};

const getOmdbRatings = async (imdbId) => {
  const omdbKey = (process.env.OMDB_API_KEY || '').trim();
  if (!omdbKey || !imdbId || typeof imdbId !== 'string') return null;

  const cleanImdbId = imdbId.trim();
  const cacheKey = `omdb:ratings:${cleanImdbId}`;

  if (redis.status === 'ready') {
    try {
      const cached = await redis.get(cacheKey);
      if (cached) return JSON.parse(cached);
    } catch {
      // Fall through to OMDb API
    }
  }

  try {
    const { data } = await axios.get('https://www.omdbapi.com/', {
      params: { i: cleanImdbId, apikey: omdbKey },
      timeout: 5000,
    });

    if (!data || data.Response !== 'True') return null;

    const ratingsList = Array.isArray(data.Ratings) ? data.Ratings : [];
    const rtEntry = ratingsList.find((r) => r?.Source === 'Rotten Tomatoes');
    const mcEntry = ratingsList.find((r) => r?.Source === 'Metacritic');

    const imdbRating =
      data.imdbRating && data.imdbRating !== 'N/A' ? data.imdbRating : null;
    const imdbVotes =
      data.imdbVotes && data.imdbVotes !== 'N/A' ? data.imdbVotes : null;
    const rottenTomatoes =
      rtEntry?.Value && rtEntry.Value !== 'N/A' ? rtEntry.Value : null;
    const metascore =
      mcEntry?.Value && mcEntry.Value !== 'N/A'
        ? mcEntry.Value
        : data.Metascore && data.Metascore !== 'N/A'
          ? `${data.Metascore}/100`
          : null;

    const normalized = {
      imdbId: cleanImdbId,
      imdbUrl: `https://www.imdb.com/title/${cleanImdbId}/`,
      imdbRating,
      imdbVotes,
      rottenTomatoes,
      metascore,
    };

    if (redis.status === 'ready') {
      try {
        await redis.set(cacheKey, JSON.stringify(normalized), 'EX', CACHE_TTL_LONG);
      } catch {
        // Ignore cache write errors
      }
    }

    return normalized;
  } catch {
    return null;
  }
};

const getMediaDetails = async ({ mediaType = 'movie', id, region = 'IN' }) => {
  await ensureGenresLoaded();
  const safeRegion = /^[A-Z]{2}$/.test(String(region || '').toUpperCase())
    ? String(region).toUpperCase()
    : 'IN';

  const tmdbDetails = await withCache(
    buildCacheKey(`details:v3:${mediaType}:${id}:${safeRegion}`),
    CACHE_TTL_SHORT,
    async () => {
      const data = await tmdbGet(`/${mediaType}/${id}`, {
        append_to_response: 'credits,videos,similar,external_ids,watch/providers',
      });

      const launchDate = data.release_date || data.first_air_date || '';
      const actors = (data.credits?.cast || []).slice(0, 12).map((actor) => ({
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

      const imdbId = data.external_ids?.imdb_id || null;
      const base = {
        id: data.id,
        mediaType,
        imdbId,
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
        producers: extractProducers(data),
        trailers,
        watchProviders: extractWatchProviders(data['watch/providers'], safeRegion),
        similar: (data.similar?.results || [])
          .slice(0, 12)
          .map((item) => formatCard(item, mediaType)),
      };

      if (mediaType === 'movie') {
        return {
          ...base,
          runtime: data.runtime || null,
        };
      }

      const mappedSeasons = (data.seasons || []).map((season) => ({
        id: season.id,
        seasonNumber: season.season_number,
        name: season.name,
        episodeCount: season.episode_count,
        airDate: season.air_date || null,
        poster: buildImageUrl(season.poster_path, IMAGE_CONFIG.posterSizes.small),
      }));

      return {
        ...base,
        status: data.status || null,
        isOngoing: Boolean(data.in_production),
        lastAirDate: data.last_air_date || null,
        totalSeasons: data.number_of_seasons || 0,
        totalEpisodes: data.number_of_episodes || 0,
        seasons: sortSeasonsWithSpecialsLast(mappedSeasons),
      };
    }
  );

  const externalRatings = tmdbDetails?.imdbId
    ? await getOmdbRatings(tmdbDetails.imdbId)
    : null;

  return {
    ...tmdbDetails,
    externalRatings,
  };
};

const getMediaSnapshot = async ({ mediaType = 'movie', id }) => {
  await ensureGenresLoaded();

  return withCache(
    buildCacheKey(`snapshot:v1:${mediaType}:${id}`),
    CACHE_TTL_SHORT * 6,
    async () => {
      const data = await tmdbGet(`/${mediaType}/${id}`);
      const launchDate = data.release_date || data.first_air_date || '';
      const base = {
        id: data.id,
        mediaType,
        name: data.title || data.name || '',
        rating: Number((data.vote_average || 0).toFixed(1)),
        genres: data.genres || [],
        launchYear: launchDate ? launchDate.slice(0, 4) : null,
        releaseDate: launchDate || null,
        poster: buildImageUrl(data.poster_path, IMAGE_CONFIG.posterSizes.medium),
        backdrop: buildImageUrl(data.backdrop_path, IMAGE_CONFIG.backdropSizes.medium),
      };

      if (mediaType === 'movie') {
        return {
          ...base,
          runtime: data.runtime || null,
        };
      }

      const mappedSeasons = (data.seasons || []).map((season) => ({
        id: season.id,
        seasonNumber: season.season_number,
        name: season.name,
        episodeCount: season.episode_count,
        airDate: season.air_date || null,
      }));

      return {
        ...base,
        totalSeasons: data.number_of_seasons || 0,
        totalEpisodes: data.number_of_episodes || 0,
        seasons: sortSeasonsWithSpecialsLast(mappedSeasons),
      };
    }
  );
};

const getRawSeason = ({ id, seasonNumber }) =>
  withCache(buildCacheKey(`season-raw:v1:${id}:${seasonNumber}`), CACHE_TTL_SHORT * 6, () =>
    tmdbGet(`/tv/${id}/season/${seasonNumber}`)
  );

const getSeasonEpisodes = ({ id, seasonNumber }) =>
  withCache(buildCacheKey(`season:v2:${id}:${seasonNumber}`), CACHE_TTL_SHORT, async () => {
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
        airDate: ep.air_date || null,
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

const pickUniqueSpotlightItem = (items = [], fallbackMediaType, badge, seenKeys) => {
  for (const item of items) {
    const type = item.media_type || fallbackMediaType;
    if (type !== 'movie' && type !== 'tv') continue;
    if (!item.backdrop_path || !item.overview) continue;

    const key = `${type}:${item.id}`;
    if (seenKeys.has(key)) continue;

    seenKeys.add(key);
    return {
      ...formatCard(item, type),
      badge,
    };
  }
  return null;
};

const getSpotlight = async () => {
  await ensureGenresLoaded();

  return withCache(buildCacheKey('spotlight'), CACHE_TTL_SHORT * 2, async () => {
    const settled = await Promise.allSettled([
      tmdbGet('/trending/all/day', { page: 1 }),
      tmdbGet('/tv/on_the_air', { page: 1 }),
      tmdbGet('/movie/now_playing', { page: 1 }),
      tmdbGet('/movie/top_rated', { page: 1 }),
      tmdbGet('/discover/movie', {
        page: 1,
        sort_by: 'vote_average.desc',
        'vote_average.gte': 7.5,
        'vote_count.gte': 250,
        'vote_count.lte': 2500,
        include_adult: false,
      }),
    ]);

    const firstFailure = settled.find((r) => r.status === 'rejected')?.reason;
    const val = (idx) => (settled[idx].status === 'fulfilled' ? settled[idx].value : { results: [] });

    const seenKeys = new Set();
    const candidates = [
      pickUniqueSpotlightItem(val(0).results, undefined, '#1 Trending Today', seenKeys),
      pickUniqueSpotlightItem(val(1).results, 'tv', 'Airing Now', seenKeys),
      pickUniqueSpotlightItem(val(2).results, 'movie', 'In Theaters', seenKeys),
      pickUniqueSpotlightItem(val(3).results, 'movie', "Critics' Pick", seenKeys),
      pickUniqueSpotlightItem(val(4).results, 'movie', 'Hidden Gem', seenKeys),
    ].filter(Boolean);

    if (candidates.length === 0 && firstFailure) {
      throw firstFailure;
    }

    return { results: candidates };
  });
};

const findTitleCard = async ({ title, mediaType = 'movie', year } = {}) => {
  if (!title || typeof title !== 'string' || !title.trim()) return null;
  await ensureGenresLoaded();

  const cleanTitle = title.trim();
  const normalizedType = mediaType === 'tv' ? 'tv' : 'movie';
  const cacheKey = buildCacheKey('pick', {
    title: cleanTitle.toLowerCase(),
    mediaType: normalizedType,
    year: year ? String(year).slice(0, 4) : '',
  });

  return withCache(cacheKey, CACHE_TTL_SHORT * 6, async () => {
    const endpoint = normalizedType === 'tv' ? '/search/tv' : '/search/movie';
    const data = await tmdbGet(endpoint, {
      query: cleanTitle,
      include_adult: false,
      page: 1,
      ...(year && /^\d{4}$/.test(String(year).trim())
        ? normalizedType === 'tv'
          ? { first_air_date_year: String(year).trim() }
          : { year: String(year).trim() }
        : {}),
    });

    let candidate = (data?.results || [])[0];
    if (!candidate && year) {
      const retryData = await tmdbGet(endpoint, {
        query: cleanTitle,
        include_adult: false,
        page: 1,
      });
      candidate = (retryData?.results || [])[0];
    }

    if (!candidate) return null;
    return formatCard(candidate, normalizedType);
  });
};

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
  getMediaSnapshot,
  getMediaDetails,
  getRawSeason,
  getSeasonEpisodes,
  getEpisodeDetails,
  getImageConfig,
  getSpotlight,
  findTitleCard,
};
