const express = require('express');
const { protect } = require('../middlewares/auth.middleware');
const { uploadProfileImages } = require('../middlewares/upload.middleware');
const { validate } = require('../middlewares/validate.middleware');
const { updateProfileSchema } = require('../validators/schemas');
const { getProfile, updateProfile } = require('../controllers/user.controller');

const router = express.Router();

router.use(protect);

router.get('/profile', getProfile);
router.patch('/profile', uploadProfileImages, validate({ body: updateProfileSchema }), updateProfile);

module.exports = router;
