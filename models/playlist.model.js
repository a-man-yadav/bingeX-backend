const mongoose = require('mongoose');

const playlistItemSchema = new mongoose.Schema(
  {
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
    addedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const playlistSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    title: {
      type: String,
      required: [true, 'Playlist title is required'],
      trim: true,
      minlength: [2, 'Playlist title must be at least 2 characters'],
      maxlength: [80, 'Playlist title cannot exceed 80 characters'],
    },
    description: {
      type: String,
      trim: true,
      maxlength: [500, 'Description cannot exceed 500 characters'],
      default: '',
    },
    tags: {
      type: [String],
      default: [],
    },
    visibility: {
      type: String,
      enum: ['public', 'private'],
      default: 'private',
    },
    items: {
      type: [playlistItemSchema],
      default: [],
    },
    likedBy: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
      default: [],
    },
    likesCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    savedBy: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
      default: [],
    },
    savesCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    clonedFrom: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Playlist',
      default: null,
    },
  },
  { timestamps: true }
);

playlistSchema.index({ userId: 1, updatedAt: -1 });
playlistSchema.index({ visibility: 1, likesCount: -1, savesCount: -1, createdAt: -1 });
playlistSchema.index({ visibility: 1, tags: 1 });

const Playlist = mongoose.model('Playlist', playlistSchema);

module.exports = Playlist;
