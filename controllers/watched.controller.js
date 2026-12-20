const Watched = require('../models/watched.model');
const Watchlist = require('../models/watchlist.model');
const User = require('../models/user.model');
const tmdbService = require('../services/tmdb.service');

const isDigits = (value) => /^\d+$/.test(String(value));

const parseUserRating = (raw) => {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 1 || num > 10) return null;
  return num;
};

const handleError = (res, error) => {
  if (error.response?.status === 404) {
    return res.status(404).json({ message: 'TMDB item not found' });
  }
  if (error.response) {
    return res.status(502).json({ message: 'Upstream TMDB service error' });
  }
  return res.status(500).json({ message: error.message || 'Internal server error' });
};

const STAT_FIELDS = [
  'moviesWatchedCount',
  'seriesCompletedCount',
  'movieWatchMinutes',
  'seriesWatchMinutes',
];

const getTodayIso = () => new Intl.DateTimeFormat('en-CA').format(new Date());

const isReleasedDate = (dateStr) =>
  typeof dateStr === 'string' && dateStr.length >= 10 && dateStr.slice(0, 10) <= getTodayIso();

const adjustUserStats = async (userId, deltas) => {
  const inc = {};
  for (const [key, val] of Object.entries(deltas)) {
    if (val) inc[key] = val;
  }
  if (Object.keys(inc).length === 0) return;

  const updated = await User.findByIdAndUpdate(userId, { $inc: inc }, { new: true }).select(
    STAT_FIELDS.join(' ')
  );
  if (!updated) return;

  const clampSet = {};
  for (const field of STAT_FIELDS) {
    if ((updated[field] || 0) < 0) clampSet[field] = 0;
  }
  if (Object.keys(clampSet).length > 0) {
    await User.updateOne({ _id: userId }, { $set: clampSet });
  }
};

const buildSnapshot = (details, mediaType) => ({
  name: details.name,
  year: details.launchYear,
  poster: details.poster,
  tmdbRating: details.rating,
  genres: details.genres || [],
  mediaType,
});

const removeFromWatchlistIfPresent = async (userId, tmdbId, mediaType) => {
  const removed = await Watchlist.findOneAndDelete({ userId, tmdbId, mediaType });
  if (removed) {
    await User.findByIdAndUpdate(userId, { $pull: { watchlist: removed._id } });
  }
};

const markMovieWatched = async (req, res) => {
  try {
    const { tmdbId } = req.params;
    if (!isDigits(tmdbId)) {
      return res.status(400).json({ message: 'Valid numeric tmdbId is required' });
    }

    const userRating = parseUserRating(req.body?.userRating);
    if (userRating === null) {
      return res.status(400).json({ message: 'userRating must be between 1 and 10' });
    }

    const numericId = Number(tmdbId);
    const existing = await Watched.findOne({
      userId: req.user._id,
      tmdbId: numericId,
      mediaType: 'movie',
    });

    if (existing) {
      existing.lastWatchedAt = new Date();
      if (userRating !== undefined) existing.userRating = userRating;
      await existing.save();
      await removeFromWatchlistIfPresent(req.user._id, numericId, 'movie');
      return res.status(200).json({ message: 'Movie already marked as watched', watched: existing });
    }

    const details = await tmdbService.getMediaSnapshot({ mediaType: 'movie', id: numericId });
    if (details.releaseDate && !isReleasedDate(details.releaseDate)) {
      return res.status(400).json({ message: 'Cannot mark an unreleased movie as watched' });
    }

    const runtimeMinutes = Number(details.runtime) || 0;

    const watched = await Watched.create({
      userId: req.user._id,
      tmdbId: numericId,
      ...buildSnapshot(details, 'movie'),
      totalMinutes: runtimeMinutes,
      isCompleted: true,
      ...(userRating !== undefined && { userRating }),
      lastWatchedAt: new Date(),
    });

    await Promise.all([
      adjustUserStats(req.user._id, {
        moviesWatchedCount: 1,
        movieWatchMinutes: runtimeMinutes,
      }),
      removeFromWatchlistIfPresent(req.user._id, numericId, 'movie'),
    ]);

    return res.status(201).json({ message: 'Movie marked as watched', watched });
  } catch (error) {
    return handleError(res, error);
  }
};

const markEpisodeWatched = async (req, res) => {
  try {
    const { tmdbId, seasonNumber, episodeNumber } = req.params;
    if (!isDigits(tmdbId) || !isDigits(seasonNumber) || !isDigits(episodeNumber)) {
      return res.status(400).json({
        message: 'Valid numeric tmdbId, seasonNumber, and episodeNumber are required',
      });
    }

    const numericId = Number(tmdbId);
    const sNum = Number(seasonNumber);
    const eNum = Number(episodeNumber);
    const rawIncludePrevious = req.body?.includePrevious;
    const includePrevious =
      rawIncludePrevious === 'season' || rawIncludePrevious === 'all'
        ? rawIncludePrevious
        : 'none';

    const [seriesDetails, existingWatched, initialSeasonRaw] = await Promise.all([
      tmdbService.getMediaSnapshot({ mediaType: 'tv', id: numericId }),
      Watched.findOne({
        userId: req.user._id,
        tmdbId: numericId,
        mediaType: 'tv',
      }),
      includePrevious === 'none'
        ? tmdbService.getRawSeason({ id: numericId, seasonNumber: sNum })
        : Promise.resolve(null),
    ]);

    let watched = existingWatched;
    if (!watched) {
      watched = new Watched({
        userId: req.user._id,
        tmdbId: numericId,
        ...buildSnapshot(seriesDetails, 'tv'),
        totalMinutes: 0,
        watchedEpisodes: [],
        isCompleted: false,
      });
    }

    const existingKeys = new Set(
      watched.watchedEpisodes.map((ep) => `${ep.seasonNumber}:${ep.episodeNumber}`)
    );

    const episodesToAdd = [];

    if (includePrevious === 'none') {
      const targetEp = initialSeasonRaw?.episodes?.find((ep) => ep.episode_number === eNum);
      if (!targetEp) {
        return res.status(404).json({ message: 'Episode not found' });
      }
      if (!isReleasedDate(targetEp.air_date)) {
        return res.status(400).json({ message: 'Cannot mark an unreleased episode as watched' });
      }
      if (!existingKeys.has(`${sNum}:${eNum}`)) {
        episodesToAdd.push({
          seasonNumber: sNum,
          episodeNumber: eNum,
          runtimeMinutes: Number(targetEp.runtime) || 0,
        });
      }
    } else {
      const targetSeasons =
        includePrevious === 'all' && sNum > 0
          ? (seriesDetails.seasons || [])
              .map((s) => s.seasonNumber)
              .filter((num) => num >= 1 && num <= sNum)
          : [sNum];

      const seasonPayloads = await Promise.all(
        targetSeasons.map((num) => tmdbService.getRawSeason({ id: numericId, seasonNumber: num }))
      );

      const currentSeasonPayload = seasonPayloads.find((s) => s.season_number === sNum);
      const targetEp = currentSeasonPayload?.episodes?.find((ep) => ep.episode_number === eNum);
      if (!targetEp || !isReleasedDate(targetEp.air_date)) {
        return res.status(400).json({ message: 'Cannot mark an unreleased episode as watched' });
      }

      for (const seasonRaw of seasonPayloads) {
        const currentSeasonNum = seasonRaw.season_number;
        for (const ep of seasonRaw.episodes || []) {
          if (currentSeasonNum === sNum && ep.episode_number > eNum) continue;
          if (!isReleasedDate(ep.air_date)) continue;
          const key = `${currentSeasonNum}:${ep.episode_number}`;
          if (!existingKeys.has(key)) {
            existingKeys.add(key);
            episodesToAdd.push({
              seasonNumber: currentSeasonNum,
              episodeNumber: ep.episode_number,
              runtimeMinutes: Number(ep.runtime) || 0,
            });
          }
        }
      }
    }

    if (episodesToAdd.length === 0) {
      await removeFromWatchlistIfPresent(req.user._id, numericId, 'tv');
      return res.status(200).json({ message: 'Episode already marked as watched', watched });
    }

    let addedMinutes = 0;
    const now = new Date();
    for (const ep of episodesToAdd) {
      watched.watchedEpisodes.push({
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        runtimeMinutes: ep.runtimeMinutes,
        watchedAt: now,
      });
      addedMinutes += ep.runtimeMinutes;
    }

    watched.totalMinutes += addedMinutes;
    watched.lastWatchedAt = now;

    const wasCompleted = watched.isCompleted;
    const nowCompleted =
      seriesDetails.totalEpisodes > 0 &&
      watched.watchedEpisodes.length >= seriesDetails.totalEpisodes;
    watched.isCompleted = nowCompleted;

    await watched.save();

    await Promise.all([
      adjustUserStats(req.user._id, {
        seriesWatchMinutes: addedMinutes,
        seriesCompletedCount: !wasCompleted && nowCompleted ? 1 : 0,
      }),
      removeFromWatchlistIfPresent(req.user._id, numericId, 'tv'),
    ]);

    return res.status(200).json({
      message:
        episodesToAdd.length === 1
          ? 'Episode marked as watched'
          : `${episodesToAdd.length} episodes marked as watched`,
      addedEpisodes: episodesToAdd.length,
      watched,
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const markSeasonWatched = async (req, res) => {
  try {
    const { tmdbId, seasonNumber } = req.params;
    if (!isDigits(tmdbId) || !isDigits(seasonNumber)) {
      return res.status(400).json({
        message: 'Valid numeric tmdbId and seasonNumber are required',
      });
    }

    const numericId = Number(tmdbId);
    const sNum = Number(seasonNumber);

    const [seriesDetails, seasonRaw] = await Promise.all([
      tmdbService.getMediaSnapshot({ mediaType: 'tv', id: numericId }),
      tmdbService.getRawSeason({ id: numericId, seasonNumber: sNum }),
    ]);

    let watched = await Watched.findOne({
      userId: req.user._id,
      tmdbId: numericId,
      mediaType: 'tv',
    });

    if (!watched) {
      watched = new Watched({
        userId: req.user._id,
        tmdbId: numericId,
        ...buildSnapshot(seriesDetails, 'tv'),
        totalMinutes: 0,
        watchedEpisodes: [],
        isCompleted: false,
      });
    }

    const existingKeys = new Set(
      watched.watchedEpisodes.map((ep) => `${ep.seasonNumber}:${ep.episodeNumber}`)
    );

    const releasedEpisodes = (seasonRaw.episodes || []).filter((ep) => isReleasedDate(ep.air_date));
    if (releasedEpisodes.length === 0) {
      return res.status(400).json({ message: 'No released episodes in this season yet' });
    }

    let addedMinutes = 0;
    let addedEpisodesCount = 0;

    for (const ep of releasedEpisodes) {
      const key = `${sNum}:${ep.episode_number}`;
      if (!existingKeys.has(key)) {
        const epRuntime = Number(ep.runtime) || 0;
        watched.watchedEpisodes.push({
          seasonNumber: sNum,
          episodeNumber: ep.episode_number,
          runtimeMinutes: epRuntime,
          watchedAt: new Date(),
        });
        addedMinutes += epRuntime;
        addedEpisodesCount += 1;
      }
    }

    if (addedEpisodesCount === 0) {
      await removeFromWatchlistIfPresent(req.user._id, numericId, 'tv');
      return res.status(200).json({ message: 'Season already marked as watched', watched });
    }

    watched.totalMinutes += addedMinutes;
    watched.lastWatchedAt = new Date();

    const wasCompleted = watched.isCompleted;
    const nowCompleted =
      seriesDetails.totalEpisodes > 0 &&
      watched.watchedEpisodes.length >= seriesDetails.totalEpisodes;
    watched.isCompleted = nowCompleted;

    await watched.save();

    await Promise.all([
      adjustUserStats(req.user._id, {
        seriesWatchMinutes: addedMinutes,
        seriesCompletedCount: !wasCompleted && nowCompleted ? 1 : 0,
      }),
      removeFromWatchlistIfPresent(req.user._id, numericId, 'tv'),
    ]);

    return res.status(200).json({
      message: `Season ${sNum} marked as watched (${addedEpisodesCount} episodes added)`,
      addedEpisodes: addedEpisodesCount,
      addedMinutes,
      watched,
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const unmarkEpisodeWatched = async (req, res) => {
  try {
    const { tmdbId, seasonNumber, episodeNumber } = req.params;
    if (!isDigits(tmdbId) || !isDigits(seasonNumber) || !isDigits(episodeNumber)) {
      return res.status(400).json({
        message: 'Valid numeric tmdbId, seasonNumber, and episodeNumber are required',
      });
    }

    const numericId = Number(tmdbId);
    const sNum = Number(seasonNumber);
    const eNum = Number(episodeNumber);

    const watched = await Watched.findOne({
      userId: req.user._id,
      tmdbId: numericId,
      mediaType: 'tv',
    });

    if (!watched) {
      return res.status(404).json({ message: 'Series not found in watched history' });
    }

    const idx = watched.watchedEpisodes.findIndex(
      (ep) => ep.seasonNumber === sNum && ep.episodeNumber === eNum
    );
    if (idx === -1) {
      return res.status(404).json({ message: 'Episode not found in watched history' });
    }

    const [removed] = watched.watchedEpisodes.splice(idx, 1);
    const removedMinutes = Number(removed.runtimeMinutes) || 0;
    watched.totalMinutes = Math.max(0, watched.totalMinutes - removedMinutes);

    const wasCompleted = watched.isCompleted;
    const isDeleted = watched.watchedEpisodes.length === 0;
    if (isDeleted) {
      await watched.deleteOne();
    } else {
      watched.isCompleted = false;
      await watched.save();
    }

    await adjustUserStats(req.user._id, {
      seriesWatchMinutes: -removedMinutes,
      seriesCompletedCount: wasCompleted ? -1 : 0,
    });

    return res.status(200).json({
      message: 'Episode removed from watched history',
      watched: isDeleted ? null : watched,
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const unmarkWatched = async (req, res) => {
  try {
    const { mediaType, tmdbId } = req.params;
    if (mediaType !== 'movie' && mediaType !== 'tv') {
      return res.status(400).json({ message: 'mediaType must be movie or tv' });
    }
    if (!isDigits(tmdbId)) {
      return res.status(400).json({ message: 'Valid numeric tmdbId is required' });
    }

    const watched = await Watched.findOneAndDelete({
      userId: req.user._id,
      tmdbId: Number(tmdbId),
      mediaType,
    });

    if (!watched) {
      return res.status(404).json({ message: 'Item not found in watched history' });
    }

    if (mediaType === 'movie') {
      await adjustUserStats(req.user._id, {
        moviesWatchedCount: -1,
        movieWatchMinutes: -(Number(watched.totalMinutes) || 0),
      });
    } else {
      await adjustUserStats(req.user._id, {
        seriesCompletedCount: watched.isCompleted ? -1 : 0,
        seriesWatchMinutes: -(Number(watched.totalMinutes) || 0),
      });
    }

    return res.status(200).json({ message: 'Removed from watched history' });
  } catch (error) {
    return handleError(res, error);
  }
};

const getWatchedList = async (req, res) => {
  try {
    const { mediaType } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));

    const filter = { userId: req.user._id };
    if (mediaType) {
      if (mediaType !== 'movie' && mediaType !== 'tv') {
        return res.status(400).json({ message: 'mediaType must be movie or tv' });
      }
      filter.mediaType = mediaType;
    }

    const [items, totalResults] = await Promise.all([
      Watched.find(filter)
        .sort({ lastWatchedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Watched.countDocuments(filter),
    ]);

    return res.status(200).json({
      page,
      totalPages: Math.max(1, Math.ceil(totalResults / limit)),
      totalResults,
      results: items,
    });
  } catch (error) {
    return handleError(res, error);
  }
};

const getWatchedStatus = async (req, res) => {
  try {
    const { mediaType, tmdbId } = req.params;
    if (mediaType !== 'movie' && mediaType !== 'tv') {
      return res.status(400).json({ message: 'mediaType must be movie or tv' });
    }
    if (!isDigits(tmdbId)) {
      return res.status(400).json({ message: 'Valid numeric tmdbId is required' });
    }

    const watched = await Watched.findOne({
      userId: req.user._id,
      tmdbId: Number(tmdbId),
      mediaType,
    }).lean();

    return res.status(200).json({ watched: watched || null });
  } catch (error) {
    return handleError(res, error);
  }
};

const getContinueWatching = async (req, res) => {
  try {
    const rawLimit = parseInt(req.query.limit, 10);
    const maxItems = Number.isInteger(rawLimit) ? Math.min(12, Math.max(1, rawLimit)) : 3;

    const trackedSeries = await Watched.find({
      userId: req.user._id,
      mediaType: 'tv',
      isCompleted: false,
    })
      .sort({ lastWatchedAt: -1 })
      .limit(Math.max(maxItems * 2, 6))
      .lean();

    if (trackedSeries.length === 0) {
      return res.status(200).json({ results: [] });
    }

    const enriched = await Promise.all(
      trackedSeries.map(async (doc) => {
        try {
          const details = await tmdbService.getMediaSnapshot({
            mediaType: 'tv',
            id: doc.tmdbId,
          });
          const watchedList = doc.watchedEpisodes || [];
          const watchedKeys = new Set(
            watchedList.map((ep) => `${ep.seasonNumber}:${ep.episodeNumber}`)
          );
          const watchedBySeason = {};
          let maxSeason = 1;
          let maxEpisode = 0;

          for (const ep of watchedList) {
            watchedBySeason[ep.seasonNumber] = (watchedBySeason[ep.seasonNumber] || 0) + 1;
            if (
              ep.seasonNumber > maxSeason ||
              (ep.seasonNumber === maxSeason && ep.episodeNumber > maxEpisode)
            ) {
              maxSeason = ep.seasonNumber;
              maxEpisode = ep.episodeNumber;
            }
          }

          const regularSeasons = (details.seasons || [])
            .filter((s) => s.seasonNumber >= 1)
            .sort((a, b) => a.seasonNumber - b.seasonNumber);

          let nextEpisode = null;

          // First look for the next released unwatched episode at or after highest watched
          for (const season of regularSeasons) {
            const sNum = season.seasonNumber;
            if (sNum < maxSeason) continue;
            if (season.episodeCount > 0 && (watchedBySeason[sNum] || 0) >= season.episodeCount) {
              continue;
            }
            if (season.airDate && !isReleasedDate(season.airDate)) continue;

            const seasonData = await tmdbService.getSeasonEpisodes({
              id: doc.tmdbId,
              seasonNumber: sNum,
            });
            const candidate = (seasonData.episodes || []).find((ep) => {
              if (sNum === maxSeason && ep.episodeNumber <= maxEpisode) return false;
              return isReleasedDate(ep.airDate) && !watchedKeys.has(`${sNum}:${ep.episodeNumber}`);
            });

            if (candidate) {
              nextEpisode = {
                seasonNumber: sNum,
                episodeNumber: candidate.episodeNumber,
                name: candidate.name || `Episode ${candidate.episodeNumber}`,
                airDate: candidate.airDate,
              };
              break;
            }
          }

          // Fallback: check earlier seasons in case user skipped an earlier released episode
          if (!nextEpisode) {
            for (const season of regularSeasons) {
              const sNum = season.seasonNumber;
              if (season.episodeCount > 0 && (watchedBySeason[sNum] || 0) >= season.episodeCount) {
                continue;
              }
              if (season.airDate && !isReleasedDate(season.airDate)) continue;

              const seasonData = await tmdbService.getSeasonEpisodes({
                id: doc.tmdbId,
                seasonNumber: sNum,
              });
              const candidate = (seasonData.episodes || []).find(
                (ep) => isReleasedDate(ep.airDate) && !watchedKeys.has(`${sNum}:${ep.episodeNumber}`)
              );

              if (candidate) {
                nextEpisode = {
                  seasonNumber: sNum,
                  episodeNumber: candidate.episodeNumber,
                  name: candidate.name || `Episode ${candidate.episodeNumber}`,
                  airDate: candidate.airDate,
                };
                break;
              }
            }
          }

          if (!nextEpisode) return null;

          return {
            tmdbId: doc.tmdbId,
            mediaType: 'tv',
            name: doc.name,
            year: doc.year,
            poster: doc.poster,
            tmdbRating: doc.tmdbRating,
            watchedCount: watchedList.length,
            totalEpisodes: details.totalEpisodes || 0,
            nextEpisode,
          };
        } catch {
          return null;
        }
      })
    );

    return res.status(200).json({ results: enriched.filter(Boolean).slice(0, maxItems) });
  } catch (error) {
    return handleError(res, error);
  }
};

module.exports = {
  markMovieWatched,
  markEpisodeWatched,
  markSeasonWatched,
  unmarkEpisodeWatched,
  unmarkWatched,
  getWatchedList,
  getWatchedStatus,
  getContinueWatching,
};
