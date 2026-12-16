const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const emptyToUndefined = (value) => {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  return value;
};

const mediaAssetSchema = new mongoose.Schema(
  {
    url: { type: String, default: null },
    publicId: { type: String, default: null },
  },
  { _id: false }
);

const userSchema = new mongoose.Schema(
  {
    username: {
      type: String,
      required: [true, 'Username is required'],
      trim: true,
      minlength: [3, 'Username must be at least 3 characters'],
      maxlength: [15, 'Username cannot exceed 15 characters'],
    },
    email: {
      type: String,
      unique: true,
      sparse: true,
      lowercase: true,
      trim: true,
      set: emptyToUndefined,
      match: [/^\S+@\S+\.\S+$/, 'Please provide a valid email'],
    },
    phone: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
      set: emptyToUndefined,
      match: [/^\+?[1-9]\d{9,14}$/, 'Please provide a valid mobile number'],
    },
    password: {
      type: String,
      required: [
        function () {
          return !this.googleId;
        },
        'Password is required',
      ],
      minlength: [8, 'Password must be at least 8 characters'],
      validate: {
        validator: function (value) {
          if (!value || this.$locals?.skipPasswordHash) return true;
          if (typeof this.isModified === 'function' && !this.isModified('password')) {
            return true;
          }
          return /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9\s]).{8,}$/.test(value);
        },
        message:
          'Password must contain at least one uppercase letter, one lowercase letter, one number, and one special character',
      },
      select: false,
    },
    googleId: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
      set: emptyToUndefined,
    },
    isEmailVerified: {
      type: Boolean,
      default: false,
    },
    isPhoneVerified: {
      type: Boolean,
      default: false,
    },
    avatar: {
      type: mediaAssetSchema,
      default: () => ({ url: null, publicId: null }),
    },
    banner: {
      type: mediaAssetSchema,
      default: () => ({ url: null, publicId: null }),
    },
    bio: {
      type: String,
      trim: true,
      maxlength: [160, 'Bio cannot exceed 160 characters'],
      default: '',
    },
    watchlist: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Watchlist', // Update ref name if your future model is named differently (e.g. 'Media')
      },
    ],
    moviesWatchedCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    seriesCompletedCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    movieWatchMinutes: {
      type: Number,
      default: 0,
      min: 0,
    },
    seriesWatchMinutes: {
      type: Number,
      default: 0,
      min: 0,
    },
    role: {
      type: String,
      enum: ['user', 'admin'],
      default: 'user',
    },
  },
  { timestamps: true }
);

userSchema.pre('validate', function () {
  if (!this.email && !this.phone) {
    this.invalidate('email', 'Either email or phone number is required');
  }
});

userSchema.pre('save', async function () {
  if (!this.isModified('password') || !this.password || this.$locals?.skipPasswordHash) return;
  this.password = await bcrypt.hash(this.password, 10);
});

userSchema.methods.comparePassword = async function (candidatePassword) {
  if (!this.password) return false;
  return bcrypt.compare(candidatePassword, this.password);
};

const User = mongoose.model('User', userSchema);

module.exports = User;
