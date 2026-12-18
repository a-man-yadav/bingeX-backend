# BingeX — Backend API

RESTful API powering **BingeX**, handling authentication, TMDB discovery & caching, watch history/progress tracking, watchlists, public/private playlists, media uploads, and personalized Gemini AI recommendations.

## Overview

The backend is built with Express 5 and MongoDB (Mongoose), backed by Redis for OTP verification flows and high-speed TMDB response caching. All user-specific resources (profiles, watchlists, watch history, private/cloned/saved playlists, and AI chat) enforce JWT cookie authentication (`httpOnly`) and strict per-user authorization checks.

## Core Modules & Capabilities

- **Authentication & OTP (`/api/auth`)**:
  - Signup, login, logout, and current-session lookup via `httpOnly` JWT cookies (`sameSite: 'none'` + `secure` in production for cross-domain hosting).
  - Redis-backed 6-digit OTP verification and password reset with SHA-256 hashing, attempt caps, and 60s resend cooldowns.
  - Transactional email OTP delivery via **Brevo HTTPS API** (with Nodemailer SMTP fallback for local development) and optional Twilio SMS support.
  - Google Sign-In token verification (`POST /api/auth/google`).
- **TMDB Discovery & Details (`/api/tmdb`)**:
  - Redis-cached endpoints for Spotlight hero picks, Trending, Popular This Week, Top Rated (up to 250 ranked entries), Discover filtering, Multi-search (movies, series, notable people), Person credits, Media details (cast, directors, producers, trailers, similar titles), Season episodes (with air dates), and Episode details.
- **User Profile & Media Uploads (`/api/user`)**:
  - Protected profile retrieval (`createdAt`, formatted watch-time stats, recent movies/series, and total episodes watched).
  - Profile updates (`username`, `bio`) and `multer` + **Cloudinary** image uploads for user avatars and banners (JPEG/PNG/WEBP up to 5 MB).
- **Watch History & Continue Watching (`/api/watched`)**:
  - Movie tracking, atomic single/multi-episode tracking (`includePrevious` for season or prior seasons), full season marking, and unmarking.
  - Rejects marking unreleased movies, seasons, or future episodes.
  - Automatically removes titles from the user's Watchlist when watched and maintains user watch-time & completion counters.
  - `GET /api/watched/continue-watching` computes the next released unwatched episode for each in-progress series.
- **Separated Watchlists (`/api/watchlist`)**:
  - Protected, user-scoped endpoints separated by `movie` and `tv`, with fast ID-set lookups (`/ids`) and add/remove/check endpoints.
- **Public & Private Playlists (`/api/playlists`)**:
  - Full CRUD for playlists with `public` / `private` visibility, normalized tags, owner-only edits/deletes, and privacy enforcement on `GET /:id` (`401`/`403` for non-owners on private lists).
  - Community features: public search/sort by popularity/likes/saves/newest, like, save, and clone (`POST /:id/clone`).
- **Personalized Gemini AI Assistant (`/api/ai`)**:
  - Protected and rate-limited (`express-rate-limit`) `POST /api/ai/chat` endpoint calling Gemini (`gemini-2.5-flash`) with strict entertainment-only system instructions and JSON schema output.
  - Injects the authenticated user's top genres, recent watched history, and watchlist from MongoDB and verifies every AI recommendation against TMDB to return real movie/series cards.

## Tech Stack

- **Runtime & Framework:** Node.js, Express 5
- **Databases & Caching:** MongoDB (Mongoose), Redis (`ioredis`)
- **Auth & Security:** JWT (`jsonwebtoken`), `bcryptjs`, `cookie-parser`, `cors`, `helmet`, `express-rate-limit`
- **External Services:** TMDB API v3, Google Gemini API, Brevo Transactional Email API / Nodemailer, Cloudinary, Twilio (optional)
