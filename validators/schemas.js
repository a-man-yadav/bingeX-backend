const { z } = require('zod');

const nonEmptyTrimmed = (label) =>
  z.string({ error: `${label} is required` }).trim().min(1, `${label} is required`);

const optionalTrimmed = z.string().trim().optional();

const contactFields = {
  email: optionalTrimmed,
  phone: optionalTrimmed,
  identifier: optionalTrimmed,
};

const hasContact = (val) => Boolean(val.email || val.phone || val.identifier);

const otpValueSchema = z.preprocess(
  (val) => (typeof val === 'number' ? String(val) : typeof val === 'string' ? val.trim() : ''),
  z.string().min(1, 'OTP is required').max(10, 'Invalid OTP format')
);

const signupSchema = z
  .object({
    username: nonEmptyTrimmed('Username'),
    password: z.string({ error: 'Password is required' }).min(1, 'Password is required'),
    ...contactFields,
  })
  .refine(hasContact, { message: 'Username, password, and either email or phone are required' });

const verifyOtpSchema = z
  .object({
    otp: otpValueSchema,
    ...contactFields,
  })
  .refine(hasContact, { message: 'Email or phone is required' });

const contactOnlySchema = z
  .object({
    ...contactFields,
  })
  .refine(hasContact, { message: 'Email or phone is required' });

const loginSchema = z
  .object({
    password: z.string({ error: 'Password is required' }).min(1, 'Email or phone and password are required'),
    ...contactFields,
  })
  .refine(hasContact, { message: 'Email or phone and password are required' });

const googleAuthSchema = z.object({
  idToken: nonEmptyTrimmed('Google idToken'),
});

const resetPasswordSchema = z
  .object({
    otp: otpValueSchema,
    newPassword: z.string({ error: 'newPassword is required' }).min(1, 'OTP and newPassword are required'),
    ...contactFields,
  })
  .refine(hasContact, { message: 'Email or phone is required' });

const digitsString = (label) =>
  z.string({ error: `${label} is required` }).regex(/^\d+$/, `Valid numeric ${label} is required`);

const objectIdParam = z.object({
  id: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid playlist ID'),
});

const mediaTypeEnum = z.enum(['movie', 'tv'], {
  error: 'mediaType must be movie or tv',
});

const mediaParamsSchema = z.object({
  mediaType: mediaTypeEnum,
  tmdbId: digitsString('tmdbId'),
});

const playlistItemParamsSchema = z.object({
  id: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid playlist ID'),
  mediaType: mediaTypeEnum,
  tmdbId: digitsString('tmdbId'),
});

const tagsSchema = z.union([z.array(z.string()), z.string()]).optional();

const createPlaylistSchema = z.object({
  title: z
    .string({ error: 'Playlist title is required' })
    .trim()
    .min(2, 'Playlist title must be at least 2 characters')
    .max(80, 'Playlist title cannot exceed 80 characters'),
  description: z.string().trim().max(500, 'Description cannot exceed 500 characters').optional(),
  tags: tagsSchema,
  visibility: z.enum(['public', 'private'], { error: 'visibility must be public or private' }).optional(),
});

const updatePlaylistSchema = z.object({
  title: z
    .string()
    .trim()
    .min(2, 'Playlist title must be at least 2 characters')
    .max(80, 'Playlist title cannot exceed 80 characters')
    .optional(),
  description: z.string().trim().max(500, 'Description cannot exceed 500 characters').optional(),
  tags: tagsSchema,
  visibility: z.enum(['public', 'private'], { error: 'visibility must be public or private' }).optional(),
});

const movieIdParamSchema = z.object({
  tmdbId: digitsString('tmdbId'),
});

const seasonParamSchema = z.object({
  tmdbId: digitsString('tmdbId'),
  seasonNumber: digitsString('seasonNumber'),
});

const episodeParamSchema = z.object({
  tmdbId: digitsString('tmdbId'),
  seasonNumber: digitsString('seasonNumber'),
  episodeNumber: digitsString('episodeNumber'),
});

const watchedRatingBodySchema = z
  .object({
    userRating: z.union([z.number(), z.string(), z.null()]).optional(),
    includePrevious: z.enum(['none', 'season', 'all']).optional(),
  })
  .optional();

const updateProfileSchema = z.object({
  username: z.preprocess(
    (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
    z
      .string()
      .trim()
      .min(3, 'Username must be at least 3 characters')
      .max(30, 'Username cannot exceed 30 characters')
      .optional()
  ),
  bio: z.string().trim().max(250, 'Bio cannot exceed 250 characters').optional(),
});

const aiChatBodySchema = z.object({
  message: z
    .string({ error: 'Please enter a message.' })
    .trim()
    .min(1, 'Please enter a message.')
    .max(500, 'Message cannot exceed 500 characters.'),
  history: z
    .array(
      z.object({
        role: z.string(),
        text: z.string().optional(),
        content: z.string().optional(),
      })
    )
    .optional(),
});

module.exports = {
  signupSchema,
  verifyOtpSchema,
  contactOnlySchema,
  loginSchema,
  googleAuthSchema,
  resetPasswordSchema,
  objectIdParam,
  mediaParamsSchema,
  playlistItemParamsSchema,
  createPlaylistSchema,
  updatePlaylistSchema,
  movieIdParamSchema,
  seasonParamSchema,
  episodeParamSchema,
  watchedRatingBodySchema,
  updateProfileSchema,
  aiChatBodySchema,
};
