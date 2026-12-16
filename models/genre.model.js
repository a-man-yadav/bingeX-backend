const mongoose = require('mongoose');

const genreSchema = new mongoose.Schema(
  {
    tmdbId: {
      type: Number,
      required: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    mediaType: {
      type: String,
      enum: ['movie', 'tv'],
      required: true,
    },
  },
  { timestamps: true }
);

genreSchema.index({ tmdbId: 1, mediaType: 1 }, { unique: true });

const Genre = mongoose.model('Genre', genreSchema);

module.exports = Genre;
