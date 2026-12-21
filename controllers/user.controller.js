const Watched = require('../models/watched.model');
const { formatWatchTime } = require('../utils/formatWatchTime');
const cloudinaryService = require('../services/cloudinary.service');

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
      bio: user.bio || '',
      avatar: user.avatar || { url: null, publicId: null },
      banner: user.banner || { url: null, publicId: null },
      isEmailVerified: user.isEmailVerified,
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
  const uploadedPublicIds = [];

  try {
    const user = req.user;
    const { username, bio } = req.body || {};

    if (typeof username === 'string' && username.trim()) {
      user.username = username.trim();
    }
    if (typeof bio === 'string') {
      user.bio = bio.trim();
    }

    // Validate model constraints before uploading external assets
    await user.validate();

    const oldAvatarPublicId = user.avatar?.publicId || null;
    const oldBannerPublicId = user.banner?.publicId || null;

    const avatarFile = req.files?.avatar?.[0];
    const bannerFile = req.files?.banner?.[0];

    let newAvatar = null;
    let newBanner = null;

    if (avatarFile) {
      newAvatar = await cloudinaryService.uploadBufferToCloudinary(
        avatarFile.buffer,
        'bingexx/avatars'
      );
      if (newAvatar?.publicId) uploadedPublicIds.push(newAvatar.publicId);
    }

    if (bannerFile) {
      newBanner = await cloudinaryService.uploadBufferToCloudinary(
        bannerFile.buffer,
        'bingexx/banners'
      );
      if (newBanner?.publicId) uploadedPublicIds.push(newBanner.publicId);
    }

    if (newAvatar) user.avatar = newAvatar;
    if (newBanner) user.banner = newBanner;

    await user.save();

    // Only remove old Cloudinary assets after MongoDB save succeeds
    const oldAssetsToDelete = [];
    if (newAvatar && oldAvatarPublicId && oldAvatarPublicId !== newAvatar.publicId) {
      oldAssetsToDelete.push(oldAvatarPublicId);
    }
    if (newBanner && oldBannerPublicId && oldBannerPublicId !== newBanner.publicId) {
      oldAssetsToDelete.push(oldBannerPublicId);
    }
    if (oldAssetsToDelete.length > 0) {
      await Promise.allSettled(
        oldAssetsToDelete.map((publicId) => cloudinaryService.deleteFromCloudinary(publicId))
      );
    }

    const payload = await buildProfilePayload(user);

    return res.status(200).json({
      message: 'Profile updated successfully',
      ...payload,
    });
  } catch (error) {
    // Clean up newly uploaded assets if a second upload or DB save failed
    if (uploadedPublicIds.length > 0) {
      await Promise.allSettled(
        uploadedPublicIds.map((publicId) => cloudinaryService.deleteFromCloudinary(publicId))
      );
    }

    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map((err) => err.message);
      return res.status(400).json({ message: messages[0] || 'Validation failed', errors: messages });
    }
    if (error.code === 11000) {
      const field = Object.keys(error.keyPattern || {})[0] || 'field';
      return res.status(409).json({ message: `User with this ${field} already exists` });
    }
    return res.status(500).json({ message: error.message || 'Internal server error' });
  }
};

module.exports = {
  getProfile,
  updateProfile,
};
