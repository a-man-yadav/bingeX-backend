const Watched = require('../models/watched.model');
const { formatWatchTime } = require('../utils/formatWatchTime');
const {
  uploadBufferToCloudinary,
  deleteFromCloudinary,
} = require('../services/cloudinary.service');

const buildProfilePayload = async (user) => {
  const [recentMovies, recentSeries, episodesAgg] = await Promise.all([
    Watched.find({ userId: user._id, mediaType: 'movie' })
      .sort({ lastWatchedAt: -1 })
      .limit(15)
      .lean(),
    Watched.find({ userId: user._id, mediaType: 'tv' })
      .sort({ lastWatchedAt: -1 })
      .limit(15)
      .lean(),
    Watched.aggregate([
      { $match: { userId: user._id, mediaType: 'tv' } },
      {
        $group: {
          _id: null,
          total: { $sum: { $size: { $ifNull: ['$watchedEpisodes', []] } } },
        },
      },
    ]),
  ]);

  const episodesWatchedCount = episodesAgg[0]?.total || 0;

  return {
    user: {
      id: user._id,
      username: user.username,
      email: user.email,
      phone: user.phone,
      bio: user.bio || '',
      avatar: user.avatar || { url: null, publicId: null },
      banner: user.banner || { url: null, publicId: null },
      isEmailVerified: user.isEmailVerified,
      isPhoneVerified: user.isPhoneVerified,
      createdAt: user.createdAt,
    },
    stats: {
      moviesWatchedCount: user.moviesWatchedCount || 0,
      movieWatchTime: formatWatchTime(user.movieWatchMinutes),
      episodesWatchedCount,
      seriesCompletedCount: user.seriesCompletedCount || 0,
      seriesWatchTime: formatWatchTime(user.seriesWatchMinutes),
    },
    recentMovies,
    recentSeries,
  };
};

const getProfile = async (req, res) => {
  try {
    const payload = await buildProfilePayload(req.user);
    return res.status(200).json(payload);
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Internal server error' });
  }
};

const updateProfile = async (req, res) => {
  try {
    const user = req.user;
    const { username, bio } = req.body || {};

    if (typeof username === 'string' && username.trim()) {
      user.username = username.trim();
    }
    if (typeof bio === 'string') {
      user.bio = bio.trim();
    }

    const avatarFile = req.files?.avatar?.[0];
    const bannerFile = req.files?.banner?.[0];

    if (avatarFile) {
      const uploaded = await uploadBufferToCloudinary(avatarFile.buffer, 'bingexx/avatars');
      await deleteFromCloudinary(user.avatar?.publicId);
      user.avatar = uploaded;
    }

    if (bannerFile) {
      const uploaded = await uploadBufferToCloudinary(bannerFile.buffer, 'bingexx/banners');
      await deleteFromCloudinary(user.banner?.publicId);
      user.banner = uploaded;
    }

    await user.save();
    const payload = await buildProfilePayload(user);

    return res.status(200).json({
      message: 'Profile updated successfully',
      ...payload,
    });
  } catch (error) {
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map((err) => err.message);
      return res.status(400).json({ message: messages[0] || 'Validation failed', errors: messages });
    }
    return res.status(500).json({ message: error.message || 'Internal server error' });
  }
};

module.exports = {
  getProfile,
  updateProfile,
};
