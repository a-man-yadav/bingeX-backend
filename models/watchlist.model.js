const mongoose = require('mongoose');

const watchlistSchema = new mongoose.Schema(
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
    backdrop: {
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
  },
  { timestamps: true }
);

watchlistSchema.index({ userId: 1, tmdbId: 1, mediaType: 1 }, { unique: true });
watchlistSchema.index({ userId: 1, createdAt: -1 });

const Watchlist = mongoose.model('Watchlist', watchlistSchema);

module.exports = Watchlist;
