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

const incrementUserStats = async (userId, deltas, session = null) => {
  const inc = {};
  let hasNegative = false;
  for (const [key, val] of Object.entries(deltas)) {
    if (val) {
      inc[key] = val;
      if (val < 0) hasNegative = true;
    }
  }
  if (Object.keys(inc).length === 0) return;

  if (!hasNegative) {
    await User.updateOne({ _id: userId }, { $inc: inc }, withSession({}, session));
    return;
  }

  const updated = await User.findByIdAndUpdate(
    userId,
    { $inc: inc },
    withSession(
      {
        new: true,
        select: 'moviesWatchedCount seriesCompletedCount movieWatchMinutes seriesWatchMinutes',
      },
      session
    )
  );

  if (
    updated &&
    ((updated.moviesWatchedCount || 0) < 0 ||
      (updated.movieWatchMinutes || 0) < 0 ||
      (updated.seriesCompletedCount || 0) < 0 ||
      (updated.seriesWatchMinutes || 0) < 0)
  ) {
    await reconcileUserStats(userId, session);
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

const removeFromWatchlistIfPresent = async (user, tmdbId, mediaType, session = null, onRollback = null) => {
  if (Array.isArray(user?.watchlist) && user.watchlist.length === 0) {
    return;
  }

  const userId = user._id || user;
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

const addEpisodesAtomically = async ({
  user,
  tmdbId,
  seriesDetails,
  candidateEpisodes,
  now,
  session,
  onRollback,
}) => {
  const userId = user._id;
  const totalEpisodes = Number(seriesDetails.totalEpisodes) || 0;
  const query = { userId, tmdbId, mediaType: 'tv' };

  let existing = await Watched.findOne(query, null, withSession({}, session));

  if (!existing) {
    const episodeDocs = candidateEpisodes.map((ep) => ({
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      runtimeMinutes: ep.runtimeMinutes,
      watchedAt: now,
    }));
    const addedMinutes = candidateEpisodes.reduce((sum, ep) => sum + ep.runtimeMinutes, 0);
    const nowCompleted = totalEpisodes > 0 && episodeDocs.length >= totalEpisodes;

    try {
      const [createdDoc] = await Watched.create(
        [
          {
            userId,
            tmdbId,
            ...buildSnapshot(seriesDetails, 'tv'),
            totalMinutes: addedMinutes,
            totalEpisodes,
            watchedEpisodes: episodeDocs,
            isCompleted: nowCompleted,
            lastWatchedAt: now,
          },
        ],
        withSession({}, session)
      );
      onRollback?.(() => Watched.deleteOne({ _id: createdDoc._id }));

      await incrementUserStats(
        userId,
        {
          seriesWatchMinutes: addedMinutes,
          seriesCompletedCount: nowCompleted ? 1 : 0,
        },
        session
      );
      await removeFromWatchlistIfPresent(user, tmdbId, 'tv', session, onRollback);

      return {
        watched: createdDoc,
        addedEpisodesCount: episodeDocs.length,
        addedMinutes,
      };
    } catch (error) {
      if (!session && error.code === 11000) {
        existing = await Watched.findOne(query);
        if (!existing) throw error;
      } else {
        throw error;
      }
    }
  }

  const existingKeys = new Set(
    (existing.watchedEpisodes || []).map((ep) => `${ep.seasonNumber}:${ep.episodeNumber}`)
  );
  const missing = candidateEpisodes.filter(
    (ep) => !existingKeys.has(`${ep.seasonNumber}:${ep.episodeNumber}`)
  );

  if (missing.length === 0) {
    await removeFromWatchlistIfPresent(user, tmdbId, 'tv', session, onRollback);
    return {
      watched: existing,
      addedEpisodesCount: 0,
      addedMinutes: 0,
    };
  }

  const wasCompleted = Boolean(existing.isCompleted);
  const episodeDocs = missing.map((ep) => ({
    seasonNumber: ep.seasonNumber,
    episodeNumber: ep.episodeNumber,
    runtimeMinutes: ep.runtimeMinutes,
    watchedAt: now,
  }));
  const addedMinutes = missing.reduce((sum, ep) => sum + ep.runtimeMinutes, 0);
  const projectedTotalWatched = existingKeys.size + episodeDocs.length;
  const nowCompleted = totalEpisodes > 0 && projectedTotalWatched >= totalEpisodes;

  const updateFilter =
    missing.length === 1
      ? {
          userId,
          tmdbId,
          mediaType: 'tv',
          watchedEpisodes: {
            $not: {
              $elemMatch: {
                seasonNumber: missing[0].seasonNumber,
                episodeNumber: missing[0].episodeNumber,
              },
            },
          },
        }
      : {
          _id: existing._id,
          $nor: missing.map((ep) => ({
            watchedEpisodes: {
              $elemMatch: {
                seasonNumber: ep.seasonNumber,
                episodeNumber: ep.episodeNumber,
              },
            },
          })),
        };

  const pushSpec = missing.length === 1 ? episodeDocs[0] : { $each: episodeDocs };

  const updated = await Watched.findOneAndUpdate(
    updateFilter,
    {
      $push: { watchedEpisodes: pushSpec },
      $inc: { totalMinutes: addedMinutes },
      $set: {
        lastWatchedAt: now,
        isCompleted: nowCompleted,
        ...(totalEpisodes > 0 ? { totalEpisodes } : {}),
      },
    },
    withSession({ new: true }, session)
  );

  if (!updated) {
    // Concurrent request already marked one of the target episodes; return current state
    const current = await Watched.findOne(query, null, withSession({}, session));
    await removeFromWatchlistIfPresent(user, tmdbId, 'tv', session, onRollback);
    return {
      watched: current || existing,
      addedEpisodesCount: 0,
      addedMinutes: 0,
    };
  }

  onRollback?.(async () => {
    for (const ep of missing) {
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
  });

  await incrementUserStats(
    userId,
    {
      seriesWatchMinutes: addedMinutes,
      seriesCompletedCount: !wasCompleted && nowCompleted ? 1 : 0,
    },
    session
  );

  await removeFromWatchlistIfPresent(user, tmdbId, 'tv', session, onRollback);

  return {
    watched: updated,
    addedEpisodesCount: episodeDocs.length,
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
        await removeFromWatchlistIfPresent(req.user, numericId, 'movie', session, onRollback);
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

      await incrementUserStats(
        req.user._id,
        {
          moviesWatchedCount: 1,
          movieWatchMinutes: runtimeMinutes,
        },
        session
      );
      await removeFromWatchlistIfPresent(req.user, numericId, 'movie', session, onRollback);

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
        user: req.user,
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
          user: req.user,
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

      const removedMinutes = Number(targetEp.runtimeMinutes) || 0;
      const wasCompleted = Boolean(existing.isCompleted);
      let finalDoc = null;

      if (existing.watchedEpisodes.length === 1) {
        const deleted = await Watched.findOneAndDelete(
          {
            _id: existing._id,
            watchedEpisodes: {
              $size: 1,
              $elemMatch: { seasonNumber: sNum, episodeNumber: eNum },
            },
          },
          withSession({}, session)
        );
        if (deleted) {
          onRollback?.(() => Watched.create([deleted.toObject()]).catch(() => {}));
          await incrementUserStats(
            req.user._id,
            {
              seriesWatchMinutes: -removedMinutes,
              seriesCompletedCount: wasCompleted ? -1 : 0,
            },
            session
          );
          return { watched: null };
        }
      }

      const nextMinutes = Math.max(
        0,
        existing.watchedEpisodes.reduce(
          (sum, ep) =>
            ep.seasonNumber === sNum && ep.episodeNumber === eNum
              ? sum
              : sum + (Number(ep.runtimeMinutes) || 0),
          0
        )
      );

      finalDoc = await Watched.findOneAndUpdate(
        {
          _id: existing._id,
          watchedEpisodes: { $elemMatch: { seasonNumber: sNum, episodeNumber: eNum } },
        },
        {
          $pull: { watchedEpisodes: { seasonNumber: sNum, episodeNumber: eNum } },
          $set: { totalMinutes: nextMinutes, isCompleted: false },
        },
        withSession({ new: true }, session)
      );

      if (!finalDoc) {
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
          {
            $push: { watchedEpisodes: targetEp.toObject ? targetEp.toObject() : targetEp },
            $inc: { totalMinutes: removedMinutes },
          }
        );
      });

      if (finalDoc.watchedEpisodes.length === 0) {
        await Watched.deleteOne(
          { _id: finalDoc._id, watchedEpisodes: { $size: 0 } },
          withSession({}, session)
        );
        finalDoc = null;
      }

      await incrementUserStats(
        req.user._id,
        {
          seriesWatchMinutes: -removedMinutes,
          seriesCompletedCount: wasCompleted ? -1 : 0,
        },
        session
      );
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
      const deltas =
        mediaType === 'movie'
          ? {
              moviesWatchedCount: -1,
              movieWatchMinutes: -(Number(watched.totalMinutes) || 0),
            }
          : {
              seriesCompletedCount: watched.isCompleted ? -1 : 0,
              seriesWatchMinutes: -(Number(watched.totalMinutes) || 0),
            };
      await incrementUserStats(req.user._id, deltas, session);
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
