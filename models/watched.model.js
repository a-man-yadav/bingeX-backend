const mongoose = require('mongoose');

const watchedEpisodeSchema = new mongoose.Schema(
  {
    seasonNumber: {
      type: Number,
      required: true,
      min: 0,
    },
    episodeNumber: {
      type: Number,
      required: true,
      min: 0,
    },
    runtimeMinutes: {
      type: Number,
      default: 0,
      min: 0,
    },
    watchedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const watchedSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    tmdbId: {
      type: Number,
      required: true,
    },
    mediaType: {
      type: String,
      enum: ['movie', 'tv'],
      required: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    year: {
      type: String,
      default: null,
    },
    poster: {
      type: String,
      default: null,
    },
    tmdbRating: {
      type: Number,
      default: 0,
    },
    genres: [
      {
        _id: false,
        id: Number,
        name: String,
      },
    ],
    totalMinutes: {
      type: Number,
      default: 0,
      min: 0,
    },
    totalEpisodes: {
      type: Number,
      default: 0,
      min: 0,
    },
    watchedEpisodes: {
      type: [watchedEpisodeSchema],
      default: [],
    },
    isCompleted: {
      type: Boolean,
      default: false,
    },
    userRating: {
      type: Number,
      min: 1,
      max: 10,
    },
    lastWatchedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true }
);

watchedSchema.index({ userId: 1, tmdbId: 1, mediaType: 1 }, { unique: true });
watchedSchema.index({ userId: 1, mediaType: 1, lastWatchedAt: -1 });

const Watched = mongoose.model('Watched', watchedSchema);

module.exports = Watched;
