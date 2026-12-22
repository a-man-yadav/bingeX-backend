process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-unit-tests';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-for-unit-tests';
process.env.CLIENT_URL = 'https://binge-x-eosin.vercel.app,http://localhost:5173';
process.env.NODE_ENV = 'test';

const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const app = require('../server');
const User = require('../models/user.model');
const Watched = require('../models/watched.model');
const Watchlist = require('../models/watchlist.model');
const Playlist = require('../models/playlist.model');
const { redis } = require('../db/redis');
const authController = require('../controllers/auth.controller');
const userController = require('../controllers/user.controller');
const watchedController = require('../controllers/watched.controller');
const watchlistController = require('../controllers/watchlist.controller');
const playlistController = require('../controllers/playlist.controller');
const { protect, resolveAuthUser } = require('../middlewares/auth.middleware');
const {
  isTrustedOrigin,
  signCsrfToken,
  verifyCsrfToken,
  csrfProtection,
} = require('../middlewares/csrf.middleware');
const cloudinaryService = require('../services/cloudinary.service');
const otpService = require('../services/otp.service');
const tmdbService = require('../services/tmdb.service');
const { runInTransaction } = require('../utils/dbTransaction');

const createMockRes = () => {
  const res = {
    statusCode: 200,
    headers: {},
    cookies: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    setHeader(key, val) {
      this.headers[key.toLowerCase()] = val;
    },
    cookie(name, val, opts) {
      this.cookies[name] = { val, opts };
    },
    clearCookie(name, opts) {
      this.cookies[name] = { val: null, opts, cleared: true };
    },
  };
  return res;
};

const startTestServer = () =>
  new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });

afterEach(() => {
  mock.restoreAll();
});

describe('1. CSRF protection & trusted origin validation', () => {
  it('validates multi-origin and normalized CLIENT_URL entries', () => {
    assert.equal(isTrustedOrigin('https://binge-x-eosin.vercel.app'), true);
    assert.equal(isTrustedOrigin('https://binge-x-eosin.vercel.app/'), true);
    assert.equal(isTrustedOrigin('http://localhost:5173'), true);
    assert.equal(isTrustedOrigin('http://127.0.0.1:5173'), true);
    assert.equal(isTrustedOrigin('https://evil.example.com'), false);
  });

  it('rejects untrusted origins, missing origins on cookie auth, and missing/invalid CSRF tokens over HTTP', async () => {
    const srv = await startTestServer();
    try {
      // 1. Fetch CSRF token + cookie
      const tokenRes = await fetch(`${srv.baseUrl}/api/auth/csrf-token`, {
        headers: { Origin: 'https://binge-x-eosin.vercel.app' },
      });
      assert.equal(tokenRes.status, 200);
      const tokenJson = await tokenRes.json();
      assert.ok(tokenJson.csrfToken);

      const setCookie = tokenRes.headers.get('set-cookie') || '';
      const secretMatch = setCookie.match(/csrfSecret=([^;]+)/);
      assert.ok(secretMatch, 'Expected csrfSecret cookie to be set');
      const csrfCookie = `csrfSecret=${secretMatch[1]}`;

      const userId = new mongoose.Types.ObjectId();
      const authJwt = jwt.sign(
        { id: userId, role: 'user', tokenVersion: 0 },
        process.env.JWT_SECRET,
        { expiresIn: '1h' }
      );
      const bothCookies = `${csrfCookie}; token=${authJwt}`;

      // 2. Untrusted Origin rejected with 403 (CORS / CSRF protection)
      const badOriginRes = await fetch(`${srv.baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          Origin: 'https://evil-attacker.com',
          Cookie: bothCookies,
          'X-CSRF-Token': tokenJson.csrfToken,
        },
      });
      assert.equal(badOriginRes.status, 403);

      // 2b. Untrusted Referer without Origin rejected by CSRF middleware with CSRF_ERROR
      const badRefererRes = await fetch(`${srv.baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          Referer: 'https://evil-attacker.com/attack.html',
          Cookie: bothCookies,
          'X-CSRF-Token': tokenJson.csrfToken,
        },
      });
      assert.equal(badRefererRes.status, 403);
      assert.equal((await badRefererRes.json()).code, 'CSRF_ERROR');

      // 3. Missing Origin/Referer with auth cookie rejected
      const missingOriginRes = await fetch(`${srv.baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          Cookie: bothCookies,
          'X-CSRF-Token': tokenJson.csrfToken,
        },
      });
      assert.equal(missingOriginRes.status, 403);
      assert.equal((await missingOriginRes.json()).code, 'CSRF_ERROR');

      // 4. Trusted Origin but missing CSRF token rejected
      const missingTokenRes = await fetch(`${srv.baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          Origin: 'https://binge-x-eosin.vercel.app',
          Cookie: bothCookies,
        },
      });
      assert.equal(missingTokenRes.status, 403);
      assert.equal((await missingTokenRes.json()).code, 'CSRF_ERROR');

      // 5. Trusted Origin + valid cookie + valid X-CSRF-Token succeeds
      const okRes = await fetch(`${srv.baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          Origin: 'https://binge-x-eosin.vercel.app',
          Cookie: bothCookies,
          'X-CSRF-Token': tokenJson.csrfToken,
        },
      });
      assert.equal(okRes.status, 200);
      assert.equal((await okRes.json()).message, 'Logged out successfully');
    } finally {
      await srv.close();
    }
  });

  it('allows stateless Bearer-only API requests without CSRF cookies when Origin is absent', () => {
    const req = {
      method: 'POST',
      cookies: {},
      headers: { authorization: 'Bearer some-jwt-token' },
      get: () => undefined,
    };
    const res = createMockRes();
    let called = false;
    csrfProtection(req, res, () => {
      called = true;
    });
    assert.equal(called, true);
  });

  it('verifies timing-safe HMAC CSRF token binding', () => {
    const secret = 'a'.repeat(64);
    const token = signCsrfToken(secret);
    assert.equal(verifyCsrfToken(secret, token), true);
    assert.equal(verifyCsrfToken(secret, 'wrong-token'), false);
    assert.equal(verifyCsrfToken('b'.repeat(64), token), false);
  });
});

describe('2. JWT session invalidation via tokenVersion', () => {
  it('increments tokenVersion automatically when password is changed on an existing user', async () => {
    const user = new User({
      username: 'tester',
      email: 'tester@example.com',
      password: 'Password1!',
    });
    assert.equal(user.tokenVersion, 0);

    // Simulate persisted user updating password
    user.isNew = false;
    user.password = 'NewPassword1!';
    await userSchemaPreSaveRun(user);
    assert.equal(user.tokenVersion, 1);
  });

  it('rejects JWTs with stale or missing tokenVersion and accepts current tokenVersion', async () => {
    const userId = new mongoose.Types.ObjectId();
    mock.method(User, 'findById', async () => ({
      _id: userId,
      role: 'user',
      tokenVersion: 2,
    }));

    const staleToken = jwt.sign(
      { id: userId, role: 'user', tokenVersion: 1 },
      process.env.JWT_SECRET
    );
    const legacyToken = jwt.sign({ id: userId, role: 'user' }, process.env.JWT_SECRET);
    const freshToken = jwt.sign(
      { id: userId, role: 'user', tokenVersion: 2 },
      process.env.JWT_SECRET
    );

    const staleRes = await resolveAuthUser({ cookies: { token: staleToken }, headers: {} });
    assert.equal(staleRes.status, 401);

    const legacyRes = await resolveAuthUser({ cookies: { token: legacyToken }, headers: {} });
    assert.equal(legacyRes.status, 401);

    const freshRes = await resolveAuthUser({ cookies: { token: freshToken }, headers: {} });
    assert.equal(freshRes.status, undefined);
    assert.equal(String(freshRes.user._id), String(userId));

    // Also test protect middleware returns 401 for stale token
    const req = { cookies: { token: staleToken }, headers: {} };
    const res = createMockRes();
    let nextCalled = false;
    await protect(req, res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
  });
});

async function userSchemaPreSaveRun(doc) {
  // Trigger mongoose pre('save') middleware chain via validate + pre hook simulation
  const hooks = User.schema.s.hooks._pres.get('save') || [];
  for (const hook of hooks) {
    await hook.fn.call(doc);
  }
}

describe('3. Forgot-password account enumeration prevention', () => {
  it('returns identical status, payload, and cooldown behavior for existing and non-existing emails', async () => {
    const store = new Map();
    mock.method(redis, 'get', async (k) => store.get(k) || null);
    mock.method(redis, 'set', async (k, v) => {
      store.set(k, v);
      return 'OK';
    });
    mock.method(redis, 'del', async (k) => store.delete(k));
    Object.defineProperty(redis, 'status', { value: 'ready', configurable: true });

    mock.method(otpService, 'sendOtpNotification', async () => ({
      delivered: true,
      channel: 'mock',
    }));
    mock.method(User, 'findOne', (query) => ({
      select: () => ({
        lean: async () =>
          query.email === 'exists@example.com' ? { _id: new mongoose.Types.ObjectId() } : null,
      }),
    }));

    const resExists = createMockRes();
    const resMissing = createMockRes();

    await authController.forgotPassword({ body: { email: 'exists@example.com' } }, resExists);
    await authController.forgotPassword({ body: { email: 'missing@example.com' } }, resMissing);

    assert.equal(resExists.statusCode, 200);
    assert.equal(resMissing.statusCode, 200);
    assert.deepEqual(resExists.body, resMissing.body);

    // Repeat requests for BOTH should hit cooldown 429 identically
    const resExistsCooldown = createMockRes();
    const resMissingCooldown = createMockRes();
    await authController.forgotPassword(
      { body: { email: 'exists@example.com' } },
      resExistsCooldown
    );
    await authController.forgotPassword(
      { body: { email: 'missing@example.com' } },
      resMissingCooldown
    );

    assert.equal(resExistsCooldown.statusCode, 429);
    assert.equal(resMissingCooldown.statusCode, 429);
    assert.deepEqual(resExistsCooldown.body, resMissingCooldown.body);
  });

  it('does not leak 404 User not found during resetPassword', async () => {
    Object.defineProperty(redis, 'status', { value: 'ready', configurable: true });
    const crypto = require('crypto');
    const otpHash = crypto.createHash('sha256').update('123456').digest('hex');
    mock.method(redis, 'get', async () => JSON.stringify({ otpHash, attempts: 0 }));
    mock.method(redis, 'del', async () => 1);
    mock.method(User, 'findOne', () => ({
      select: async () => null,
    }));

    const res = createMockRes();
    await authController.resetPassword(
      { body: { email: 'ghost@example.com', otp: '123456', newPassword: 'Password1!' } },
      res
    );
    assert.equal(res.statusCode, 400);
  });
});

describe('4. Cloudinary image update ordering & rollback cleanup', () => {
  it('uploads new assets, saves MongoDB, and only deletes old Cloudinary assets afterwards', async () => {
    const events = [];
    const user = {
      _id: new mongoose.Types.ObjectId(),
      username: 'aman',
      email: 'aman@example.com',
      bio: 'hi',
      avatar: { url: 'old-av-url', publicId: 'old-avatar-id' },
      banner: { url: 'old-bn-url', publicId: 'old-banner-id' },
      validate: async () => {
        events.push('validate');
      },
      save: async () => {
        events.push('save');
      },
    };

    mock.method(cloudinaryService, 'uploadBufferToCloudinary', async (_buf, folder) => {
      events.push(`upload:${folder}`);
      return folder.includes('avatars')
        ? { url: 'new-av-url', publicId: 'new-avatar-id' }
        : { url: 'new-bn-url', publicId: 'new-banner-id' };
    });
    mock.method(cloudinaryService, 'deleteFromCloudinary', async (id) => {
      events.push(`delete:${id}`);
    });
    mock.method(Watched, 'find', () => ({
      sort: () => ({ limit: () => ({ lean: async () => [] }) }),
    }));
    mock.method(Watched, 'aggregate', async () => []);

    const req = {
      user,
      body: { username: 'aman2', bio: 'updated' },
      files: {
        avatar: [{ buffer: Buffer.from('av') }],
        banner: [{ buffer: Buffer.from('bn') }],
      },
    };
    const res = createMockRes();
    await userController.updateProfile(req, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(events, [
      'validate',
      'upload:bingexx/avatars',
      'upload:bingexx/banners',
      'save',
      'delete:old-avatar-id',
      'delete:old-banner-id',
    ]);
  });

  it('cleans up newly uploaded assets and preserves old assets when user.save() fails', async () => {
    const deleted = [];
    const user = {
      _id: new mongoose.Types.ObjectId(),
      username: 'aman',
      bio: '',
      avatar: { url: 'old-av-url', publicId: 'old-avatar-id' },
      banner: { url: null, publicId: null },
      validate: async () => {},
      save: async () => {
        const err = new Error('DB write failed');
        throw err;
      },
    };

    mock.method(cloudinaryService, 'uploadBufferToCloudinary', async () => ({
      url: 'new-av-url',
      publicId: 'new-avatar-id',
    }));
    mock.method(cloudinaryService, 'deleteFromCloudinary', async (id) => {
      deleted.push(id);
    });

    const req = {
      user,
      body: {},
      files: { avatar: [{ buffer: Buffer.from('av') }] },
    };
    const res = createMockRes();
    await userController.updateProfile(req, res);

    assert.equal(res.statusCode, 500);
    assert.deepEqual(deleted, ['new-avatar-id']);
  });
});

describe('5. Database transactions & duplicate-key 409 handling', () => {
  it('runs fallback compensating rollbacks in reverse order when MongoDB transactions are unsupported', async () => {
    const ops = [];
    const fakeSession = {
      withTransaction: async () => {
        const err = new Error('Transaction numbers are only allowed on a replica set member or mongos');
        err.code = 20;
        throw err;
      },
      endSession: async () => {},
    };
    mock.method(mongoose, 'startSession', async () => fakeSession);

    await assert.rejects(
      runInTransaction(async (session, onRollback) => {
        assert.equal(session, null);
        ops.push('step1');
        onRollback(() => ops.push('rollback1'));
        ops.push('step2');
        onRollback(() => ops.push('rollback2'));
        throw new Error('downstream failure');
      }),
      /downstream failure/
    );

    assert.deepEqual(ops, ['step1', 'step2', 'rollback2', 'rollback1']);
  });

  it('returns 409 Conflict when MongoDB throws E11000 in watched, watchlist, and playlist controllers', async () => {
    const dupErr = Object.assign(new Error('E11000 duplicate key'), {
      code: 11000,
      keyPattern: { tmdbId: 1 },
    });

    // Watchlist 11000 -> 409
    mock.method(Watchlist, 'findOne', () => ({ lean: async () => null }));
    mock.method(tmdbService, 'getMediaSnapshot', async () => {
      throw dupErr;
    });
    const wlRes = createMockRes();
    await watchlistController.addToWatchlist(
      { user: { _id: new mongoose.Types.ObjectId() }, params: { mediaType: 'movie', tmdbId: '100' } },
      wlRes
    );
    assert.equal(wlRes.statusCode, 409);

    // Watched 11000 -> 409
    mock.method(Watched, 'findOne', () => ({ lean: async () => null }));
    const wRes = createMockRes();
    await watchedController.markMovieWatched(
      { user: { _id: new mongoose.Types.ObjectId() }, params: { tmdbId: '100' }, body: {} },
      wRes
    );
    assert.equal(wRes.statusCode, 409);

    // Playlist 11000 -> 409
    mock.method(Playlist, 'create', async () => {
      throw dupErr;
    });
    const pRes = createMockRes();
    await playlistController.createPlaylist(
      { user: { _id: new mongoose.Types.ObjectId() }, body: { title: 'My List' } },
      pRes
    );
    assert.equal(pRes.statusCode, 409);
  });
});

describe('6. Concurrency: atomic episode updates & atomic playlist operations', () => {
  it('markEpisodeWatched uses atomic $not/$elemMatch/$push/$inc updates and reconciles stats without overwrite', async () => {
    const userId = new mongoose.Types.ObjectId();
    const docId = new mongoose.Types.ObjectId();
    const watchedEpisodes = [];
    let totalMinutes = 0;

    mock.method(mongoose, 'startSession', async () => ({
      withTransaction: async (fn) => fn(),
      endSession: async () => {},
    }));

    mock.method(tmdbService, 'getMediaSnapshot', async () => ({
      name: 'Test Show',
      launchYear: '2024',
      poster: null,
      rating: 8.5,
      genres: [],
      totalEpisodes: 10,
      seasons: [{ seasonNumber: 1 }],
    }));

    mock.method(tmdbService, 'getRawSeason', async () => ({
      season_number: 1,
      episodes: [
        { episode_number: 1, air_date: '2024-01-01', runtime: 45 },
        { episode_number: 2, air_date: '2024-01-08', runtime: 50 },
      ],
    }));

    mock.method(Watched, 'findOne', () => ({ _id: docId, userId, tmdbId: 55, mediaType: 'tv', watchedEpisodes }));
    mock.method(Watched, 'findOneAndUpdate', async (filter, update) => {
      const target = update?.$push?.watchedEpisodes;
      if (target) {
        const exists = watchedEpisodes.some(
          (e) =>
            e.seasonNumber === target.seasonNumber && e.episodeNumber === target.episodeNumber
        );
        if (exists) return null;
        watchedEpisodes.push(target);
        totalMinutes += update.$inc?.totalMinutes || 0;
      }
      return {
        _id: docId,
        userId,
        tmdbId: 55,
        mediaType: 'tv',
        watchedEpisodes: [...watchedEpisodes],
        totalMinutes,
        isCompleted: false,
      };
    });
    mock.method(Watched, 'aggregate', () => ({
      session: async () => [{ _id: 'tv', count: 1, totalMinutes, completedCount: 0 }],
    }));
    mock.method(Watchlist, 'findOneAndDelete', async () => null);
    let recordedMinutes = 0;
    mock.method(User, 'updateOne', async (_filter, update) => {
      if (update?.$inc?.seriesWatchMinutes) {
        recordedMinutes += update.$inc.seriesWatchMinutes;
      } else if (update?.$set?.seriesWatchMinutes !== undefined) {
        recordedMinutes = update.$set.seriesWatchMinutes;
      }
    });

    const res1 = createMockRes();
    const res2 = createMockRes();
    await Promise.all([
      watchedController.markEpisodeWatched(
        { user: { _id: userId, watchlist: [] }, params: { tmdbId: '55', seasonNumber: '1', episodeNumber: '1' }, body: {} },
        res1
      ),
      watchedController.markEpisodeWatched(
        { user: { _id: userId, watchlist: [] }, params: { tmdbId: '55', seasonNumber: '1', episodeNumber: '2' }, body: {} },
        res2
      ),
    ]);

    assert.equal(res1.statusCode, 200);
    assert.equal(res2.statusCode, 200);
    assert.equal(watchedEpisodes.length, 2);
    assert.equal(totalMinutes, 95);
    assert.equal(recordedMinutes, 95);
  });

  it('toggleLikePlaylist uses atomic $addToSet/$ne and $pull updates cleanly', async () => {
    const playlistId = new mongoose.Types.ObjectId();
    const user1 = new mongoose.Types.ObjectId();
    const user2 = new mongoose.Types.ObjectId();
    const likedBy = new Set();

    mock.method(Playlist, 'findOneAndUpdate', async (filter, update) => {
      const uid =
        (update.$addToSet && String(update.$addToSet.likedBy)) ||
        (update.$pull && String(update.$pull.likedBy));
      if (filter.likedBy?.$ne) {
        if (likedBy.has(uid)) return null;
        likedBy.add(uid);
      } else if (filter.likedBy) {
        if (!likedBy.has(uid)) return null;
        likedBy.delete(uid);
      }
      return { _id: playlistId, likesCount: likedBy.size };
    });

    const r1 = createMockRes();
    const r2 = createMockRes();
    await Promise.all([
      playlistController.toggleLikePlaylist(
        { user: { _id: user1 }, params: { id: String(playlistId) } },
        r1
      ),
      playlistController.toggleLikePlaylist(
        { user: { _id: user2 }, params: { id: String(playlistId) } },
        r2
      ),
    ]);

    assert.equal(r1.statusCode, 200);
    assert.equal(r2.statusCode, 200);
    assert.equal(likedBy.size, 2);

    // Toggling user1 again removes only user1
    const r3 = createMockRes();
    await playlistController.toggleLikePlaylist(
      { user: { _id: user1 }, params: { id: String(playlistId) } },
      r3
    );
    assert.equal(r3.statusCode, 200);
    assert.equal(r3.body.liked, false);
    assert.equal(r3.body.likesCount, 1);
    assert.equal(likedBy.has(String(user2)), true);
  });

  it('getSeriesProgress returns watched counts and backfills missing totalEpisodes', async () => {
    const userId = new mongoose.Types.ObjectId();
    const docId1 = new mongoose.Types.ObjectId();
    const docId2 = new mongoose.Types.ObjectId();

    mock.method(Watched, 'find', () => ({
      select: () => ({
        lean: async () => [
          {
            _id: docId1,
            tmdbId: 101,
            watchedEpisodes: [{ seasonNumber: 1, episodeNumber: 1 }, { seasonNumber: 1, episodeNumber: 2 }],
            totalEpisodes: 10,
            isCompleted: false,
          },
          {
            _id: docId2,
            tmdbId: 202,
            watchedEpisodes: [{ seasonNumber: 1, episodeNumber: 1 }],
            totalEpisodes: 0,
            isCompleted: false,
          },
        ],
      }),
    }));
    mock.method(tmdbService, 'getMediaSnapshot', async () => ({ totalEpisodes: 8 }));
    let backfilled = false;
    mock.method(Watched, 'updateOne', async (_filter, update) => {
      if (update?.$set?.totalEpisodes === 8) backfilled = true;
    });

    const res = createMockRes();
    await watchedController.getSeriesProgress({ user: { _id: userId } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.progress['101'], {
      watchedCount: 2,
      totalEpisodes: 10,
      isCompleted: false,
    });
    assert.deepEqual(res.body.progress['202'], {
      watchedCount: 1,
      totalEpisodes: 8,
      isCompleted: false,
    });
    assert.equal(backfilled, true);
  });
});
