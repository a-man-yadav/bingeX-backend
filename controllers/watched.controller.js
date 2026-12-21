const Watched = require('../models/watched.model');
const Watchlist = require('../models/watchlist.model');
const User = require('../models/user.model');
const tmdbService = require('../services/tmdb.service');
const { runInTransaction } = require('../utils/dbTransaction');

const isDigits = (value) => /^\d+$/.test(String(value));

const parseUserRating = (raw) => {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 1 || num > 10) return null;
  return num;
};

const handleError = (res, error) => {
  if (error.code === 11000) {
    const field = Object.keys(error.keyPattern || {})[0] || 'record';
    return res.status(409).json({ message: `Conflict: duplicate ${field}` });
  }
  if (error.name === 'ValidationError' && error.errors) {
    const messages = Object.values(error.errors).map((e) => e.message);
    return res.status(400).json({ message: messages[0] || 'Validation failed', errors: messages });
  }
  if (error.response?.status === 404) {
    return res.status(404).json({ message: 'TMDB item not found' });
  }
  if (error.response) {
    return res.status(502).json({ message: 'Upstream TMDB service error' });
  }
  return res.status(500).json({ message: error.message || 'Internal server error' });
};

const getTodayIso = () => new Intl.DateTimeFormat('en-CA').format(new Date());

const isReleasedDate = (dateStr) =>
  typeof dateStr === 'string' && dateStr.length >= 10 && dateStr.slice(0, 10) <= getTodayIso();

const withSession = (options, session) => (session ? { ...options, session } : options);

const reconcileUserStats = async (userId, session = null) => {
  const aggQuery = Watched.aggregate([
    { $match: { userId } },
    {
      $group: {
        _id: '$mediaType',
        count: { $sum: 1 },
        totalMinutes: { $sum: { $ifNull: ['$totalMinutes', 0] } },
        completedCount: { $sum: { $cond: ['$isCompleted', 1, 0] } },
      },
    },
  ]);

  const rows = await (session ? aggQuery.session(session) : aggQuery);

  let moviesWatchedCount = 0;
  let movieWatchMinutes = 0;
  let seriesCompletedCount = 0;
  let seriesWatchMinutes = 0;

  for (const row of rows) {
    if (row._id === 'movie') {
      moviesWatchedCount = row.count || 0;
      movieWatchMinutes = Math.max(0, row.totalMinutes || 0);
    } else if (row._id === 'tv') {
      seriesCompletedCount = row.completedCount || 0;
      seriesWatchMinutes = Math.max(0, row.totalMinutes || 0);
    }
  }

  await User.updateOne(
    { _id: userId },
    {
      $set: {
        moviesWatchedCount,
        movieWatchMinutes,
        seriesCompletedCount,
        seriesWatchMinutes,
      },
    },
    withSession({}, session)
  );
};

const buildSnapshot = (details, mediaType) => ({
  name: details.name,
  year: details.launchYear,
  poster: details.poster,
  tmdbRating: details.rating,
  genres: details.genres || [],
  mediaType,
});

const removeFromWatchlistIfPresent = async (userId, tmdbId, mediaType, session = null, onRollback = null) => {
  const removed = await Watchlist.findOneAndDelete(
    { userId, tmdbId, mediaType },
    withSession({}, session)
  );
  if (removed) {
    onRollback?.(async () => {
      const restored = removed.toObject();
      await Watchlist.create([restored]).catch(() => {});
    });
    await User.findByIdAndUpdate(
      userId,
      { $pull: { watchlist: removed._id } },
      withSession({}, session)
    );
    onRollback?.(() =>
      User.findByIdAndUpdate(userId, { $addToSet: { watchlist: removed._id } }).catch(() => {})
    );
  }
};

const ensureSeriesWatchedDoc = async ({ userId, tmdbId, seriesDetails, now, session, onRollback }) => {
  const query = { userId, tmdbId, mediaType: 'tv' };
  const existing = await Watched.findOne(query, null, withSession({}, session));
  if (existing) {
    return { doc: existing, created: false };
  }

  try {
    const doc = await Watched.findOneAndUpdate(
      query,
      {
        $setOnInsert: {
          userId,
          tmdbId,
          ...buildSnapshot(seriesDetails, 'tv'),
          totalMinutes: 0,
          totalEpisodes: Number(seriesDetails.totalEpisodes) || 0,
          watchedEpisodes: [],
          isCompleted: false,
          lastWatchedAt: now,
        },
      },
      withSession({ upsert: true, new: true }, session)
    );
    onRollback?.(() =>
      Watched.deleteOne({ _id: doc._id, watchedEpisodes: { $size: 0 } })
    );
    return { doc, created: true };
  } catch (error) {
    if (!session && error.code === 11000) {
      const doc = await Watched.findOne(query);
      if (doc) return { doc, created: false };
    }
    throw error;
  }
};

const addEpisodesAtomically = async ({
  userId,
  tmdbId,
  seriesDetails,
  candidateEpisodes,
  now,
  session,
  onRollback,
}) => {
  const { doc: initialDoc } = await ensureSeriesWatchedDoc({
    userId,
    tmdbId,
    seriesDetails,
    now,
    session,
    onRollback,
  });

  let latestDoc = initialDoc;
  const pushedEpisodes = [];
  let addedMinutes = 0;

  for (const ep of candidateEpisodes) {
    const updated = await Watched.findOneAndUpdate(
      {
        userId,
        tmdbId,
        mediaType: 'tv',
        watchedEpisodes: {
          $not: {
            $elemMatch: {
              seasonNumber: ep.seasonNumber,
              episodeNumber: ep.episodeNumber,
            },
          },
        },
      },
      {
        $push: {
          watchedEpisodes: {
            seasonNumber: ep.seasonNumber,
            episodeNumber: ep.episodeNumber,
            runtimeMinutes: ep.runtimeMinutes,
            watchedAt: now,
          },
        },
        $inc: { totalMinutes: ep.runtimeMinutes },
        $set: { lastWatchedAt: now },
      },
      withSession({ new: true }, session)
    );

    if (updated) {
      latestDoc = updated;
      pushedEpisodes.push(ep);
      addedMinutes += ep.runtimeMinutes;
    }
  }

  if (pushedEpisodes.length > 0) {
    onRollback?.(async () => {
      for (const ep of pushedEpisodes) {
        await Watched.findOneAndUpdate(
          {
            userId,
            tmdbId,
            mediaType: 'tv',
            watchedEpisodes: {
              $elemMatch: {
                seasonNumber: ep.seasonNumber,
                episodeNumber: ep.episodeNumber,
              },
            },
          },
          {
            $pull: {
              watchedEpisodes: {
                seasonNumber: ep.seasonNumber,
                episodeNumber: ep.episodeNumber,
              },
            },
            $inc: { totalMinutes: -ep.runtimeMinutes },
          }
        );
      }
      await Watched.deleteOne({ userId, tmdbId, mediaType: 'tv', watchedEpisodes: { $size: 0 } });
    });

    const totalEpisodes = Number(seriesDetails.totalEpisodes) || 0;
    const nowCompleted =
      totalEpisodes > 0 && latestDoc.watchedEpisodes.length >= totalEpisodes;

    if (
      latestDoc.isCompleted !== nowCompleted ||
      (totalEpisodes > 0 && latestDoc.totalEpisodes !== totalEpisodes)
    ) {
      latestDoc = await Watched.findOneAndUpdate(
        { _id: latestDoc._id },
        {
          $set: {
            isCompleted: nowCompleted,
            ...(totalEpisodes > 0 ? { totalEpisodes } : {}),
          },
        },
        withSession({ new: true }, session)
      );
    }

    await reconcileUserStats(userId, session);
  }

  await removeFromWatchlistIfPresent(userId, tmdbId, 'tv', session, onRollback);

  return {
    watched: latestDoc,
    addedEpisodesCount: pushedEpisodes.length,
    addedMinutes,
  };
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

    // Pre-fetch TMDB outside the database transaction so network calls never hold locks
    const existingOutside = await Watched.findOne({
      userId: req.user._id,
      tmdbId: numericId,
      mediaType: 'movie',
    }).lean();

    let details = null;
    if (!existingOutside) {
      details = await tmdbService.getMediaSnapshot({ mediaType: 'movie', id: numericId });
      if (details.releaseDate && !isReleasedDate(details.releaseDate)) {
        return res.status(400).json({ message: 'Cannot mark an unreleased movie as watched' });
      }
    }

    const { created, watched } = await runInTransaction(async (session, onRollback) => {
      const existing = await Watched.findOne(
        { userId: req.user._id, tmdbId: numericId, mediaType: 'movie' },
        null,
        withSession({}, session)
      );

      if (existing) {
        const updateFields = { lastWatchedAt: new Date() };
        if (userRating !== undefined) updateFields.userRating = userRating;
        const updated = await Watched.findByIdAndUpdate(
          existing._id,
          { $set: updateFields },
          withSession({ new: true }, session)
        );
        await removeFromWatchlistIfPresent(req.user._id, numericId, 'movie', session, onRollback);
        return { created: false, watched: updated };
      }

      if (!details) {
        throw new Error('Missing movie details for watch creation');
      }

      const runtimeMinutes = Number(details.runtime) || 0;
      const [createdDoc] = await Watched.create(
        [
          {
            userId: req.user._id,
            tmdbId: numericId,
            ...buildSnapshot(details, 'movie'),
            totalMinutes: runtimeMinutes,
            isCompleted: true,
            ...(userRating !== undefined && { userRating }),
            lastWatchedAt: new Date(),
          },
        ],
        withSession({}, session)
      );
      onRollback?.(() => Watched.deleteOne({ _id: createdDoc._id }));

      await reconcileUserStats(req.user._id, session);
      await removeFromWatchlistIfPresent(req.user._id, numericId, 'movie', session, onRollback);

      return { created: true, watched: createdDoc };
    });

    return res.status(created ? 201 : 200).json({
      message: created ? 'Movie marked as watched' : 'Movie already marked as watched',
      watched,
    });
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

    const [seriesDetails, initialSeasonRaw] = await Promise.all([
      tmdbService.getMediaSnapshot({ mediaType: 'tv', id: numericId }),
      includePrevious === 'none'
        ? tmdbService.getRawSeason({ id: numericId, seasonNumber: sNum })
        : Promise.resolve(null),
    ]);

    const candidateEpisodes = [];
    const seenKeys = new Set();

    if (includePrevious === 'none') {
      const targetEp = initialSeasonRaw?.episodes?.find((ep) => ep.episode_number === eNum);
      if (!targetEp) {
        return res.status(404).json({ message: 'Episode not found' });
      }
      if (!isReleasedDate(targetEp.air_date)) {
        return res.status(400).json({ message: 'Cannot mark an unreleased episode as watched' });
      }
      candidateEpisodes.push({
        seasonNumber: sNum,
        episodeNumber: eNum,
        runtimeMinutes: Number(targetEp.runtime) || 0,
      });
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
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            candidateEpisodes.push({
              seasonNumber: currentSeasonNum,
              episodeNumber: ep.episode_number,
              runtimeMinutes: Number(ep.runtime) || 0,
            });
          }
        }
      }
    }

    const now = new Date();
    const { watched, addedEpisodesCount } = await runInTransaction((session, onRollback) =>
      addEpisodesAtomically({
        userId: req.user._id,
        tmdbId: numericId,
        seriesDetails,
        candidateEpisodes,
        now,
        session,
        onRollback,
      })
    );

    if (addedEpisodesCount === 0) {
      return res.status(200).json({ message: 'Episode already marked as watched', watched });
    }

    return res.status(200).json({
      message:
        addedEpisodesCount === 1
          ? 'Episode marked as watched'
          : `${addedEpisodesCount} episodes marked as watched`,
      addedEpisodes: addedEpisodesCount,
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

    const releasedEpisodes = (seasonRaw.episodes || []).filter((ep) => isReleasedDate(ep.air_date));
    if (releasedEpisodes.length === 0) {
      return res.status(400).json({ message: 'No released episodes in this season yet' });
    }

    const seenKeys = new Set();
    const candidateEpisodes = [];
    for (const ep of releasedEpisodes) {
      const key = `${sNum}:${ep.episode_number}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        candidateEpisodes.push({
          seasonNumber: sNum,
          episodeNumber: ep.episode_number,
          runtimeMinutes: Number(ep.runtime) || 0,
        });
      }
    }

    const now = new Date();
    const { watched, addedEpisodesCount, addedMinutes } = await runInTransaction(
      (session, onRollback) =>
        addEpisodesAtomically({
          userId: req.user._id,
          tmdbId: numericId,
          seriesDetails,
          candidateEpisodes,
          now,
          session,
          onRollback,
        })
    );

    if (addedEpisodesCount === 0) {
      return res.status(200).json({ message: 'Season already marked as watched', watched });
    }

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

    const outcome = await runInTransaction(async (session, onRollback) => {
      const existing = await Watched.findOne(
        { userId: req.user._id, tmdbId: numericId, mediaType: 'tv' },
        null,
        withSession({}, session)
      );

      if (!existing) {
        return { notFoundMessage: 'Series not found in watched history' };
      }

      const targetEp = existing.watchedEpisodes.find(
        (ep) => ep.seasonNumber === sNum && ep.episodeNumber === eNum
      );
      if (!targetEp) {
        return { notFoundMessage: 'Episode not found in watched history' };
      }

      const updated = await Watched.findOneAndUpdate(
        {
          userId: req.user._id,
          tmdbId: numericId,
          mediaType: 'tv',
          watchedEpisodes: { $elemMatch: { seasonNumber: sNum, episodeNumber: eNum } },
        },
        {
          $pull: { watchedEpisodes: { seasonNumber: sNum, episodeNumber: eNum } },
        },
        withSession({ new: true }, session)
      );

      if (!updated) {
        return { notFoundMessage: 'Episode not found in watched history' };
      }

      onRollback?.(async () => {
        await Watched.findOneAndUpdate(
          {
            userId: req.user._id,
            tmdbId: numericId,
            mediaType: 'tv',
            watchedEpisodes: {
              $not: { $elemMatch: { seasonNumber: sNum, episodeNumber: eNum } },
            },
          },
          { $push: { watchedEpisodes: targetEp.toObject ? targetEp.toObject() : targetEp } }
        );
      });

      let finalDoc = null;
      if (updated.watchedEpisodes.length === 0) {
        const deleted = await Watched.findOneAndDelete(
          { _id: updated._id, watchedEpisodes: { $size: 0 } },
          withSession({}, session)
        );
        if (!deleted) {
          // Concurrent mark added another episode before delete; recompute totals
          finalDoc = await Watched.findById(updated._id, null, withSession({}, session));
        }
      } else {
        const recomputedMinutes = updated.watchedEpisodes.reduce(
          (sum, ep) => sum + (Number(ep.runtimeMinutes) || 0),
          0
        );
        finalDoc = await Watched.findByIdAndUpdate(
          updated._id,
          { $set: { totalMinutes: recomputedMinutes, isCompleted: false } },
          withSession({ new: true }, session)
        );
      }

      await reconcileUserStats(req.user._id, session);
      return { watched: finalDoc };
    });

    if (outcome.notFoundMessage) {
      return res.status(404).json({ message: outcome.notFoundMessage });
    }

    return res.status(200).json({
      message: 'Episode removed from watched history',
      watched: outcome.watched,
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

    const removed = await runInTransaction(async (session, onRollback) => {
      const watched = await Watched.findOneAndDelete(
        {
          userId: req.user._id,
          tmdbId: Number(tmdbId),
          mediaType,
        },
        withSession({}, session)
      );

      if (!watched) return null;

      onRollback?.(() => Watched.create([watched.toObject()]).catch(() => {}));
      await reconcileUserStats(req.user._id, session);
      return watched;
    });

    if (!removed) {
      return res.status(404).json({ message: 'Item not found in watched history' });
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

const getSeriesProgress = async (req, res) => {
  try {
    const docs = await Watched.find({ userId: req.user._id, mediaType: 'tv' })
      .select('tmdbId watchedEpisodes totalEpisodes isCompleted')
      .lean();

    const progress = {};

    await Promise.all(
      docs.map(async (doc) => {
        const watchedCount = doc.watchedEpisodes?.length || 0;
        if (watchedCount === 0) return;

        let totalEpisodes = Number(doc.totalEpisodes) || 0;
        let isCompleted = Boolean(doc.isCompleted);

        if (totalEpisodes === 0) {
          try {
            const details = await tmdbService.getMediaSnapshot({
              mediaType: 'tv',
              id: doc.tmdbId,
            });
            const fetchedTotal = Number(details?.totalEpisodes) || 0;
            if (fetchedTotal > 0) {
              totalEpisodes = fetchedTotal;
              isCompleted = watchedCount >= totalEpisodes;
              await Watched.updateOne(
                { _id: doc._id },
                { $set: { totalEpisodes, isCompleted } }
              ).catch(() => {});
            }
          } catch {
            // Keep watchedCount fallback if TMDB lookup fails
          }
        }

        progress[String(doc.tmdbId)] = {
          watchedCount,
          totalEpisodes,
          isCompleted,
        };
      })
    );

    return res.status(200).json({ progress });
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
  getSeriesProgress,
  reconcileUserStats,
};
