// server.js — Spotify Web App backend
// Run: node server.js
// Requires: npm install express express-session dotenv

import "dotenv/config";
import express from "express";
import session from "express-session";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// Session store — maps each browser session to that user's tokens
app.use(session({
  secret: process.env.SESSION_SECRET || randomBytes(32).toString("hex"),
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, maxAge: 1000 * 60 * 60 * 24 }, // 24 hours
}));

const CLIENT_ID     = process.env.SPOTIFY_CLIENT_ID;
const CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET;
const REDIRECT_URI  = process.env.SPOTIFY_REDIRECT_URI || "http://localhost:3000/callback";
const PORT          = process.env.PORT || 3000;

const SCOPES = [
  "user-top-read",
  "playlist-modify-private",
  "playlist-modify-public",
  "user-read-private",
  "user-read-email",
].join(" ");

// ─── Token helpers ───────────────────────────────────────────────────────────

async function refreshIfNeeded(session) {
  const now = Date.now();
  if (session.accessToken && now < session.accessTokenExp - 30_000) {
    return session.accessToken;
  }
  if (!session.refreshToken) throw new Error("Not authenticated");

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: session.refreshToken,
  });
  const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) throw new Error(`Token refresh failed: ${res.status}`);
  const data = await res.json();
  session.accessToken    = data.access_token;
  session.accessTokenExp = Date.now() + Number(data.expires_in ?? 3600) * 1000;
  return session.accessToken;
}

async function spotifyFetch(session, endpoint, method = "GET", jsonBody) {
  const token = await refreshIfNeeded(session);
  const res = await fetch(`https://api.spotify.com/${endpoint}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: jsonBody ? JSON.stringify(jsonBody) : undefined,
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`Spotify API error ${res.status}: ${txt}`);
  }
  return res.json();
}

// ─── Auth routes ─────────────────────────────────────────────────────────────

app.get("/login", (req, res) => {
  const state = randomBytes(8).toString("hex");
  req.session.oauthState = state;
  const url = "https://accounts.spotify.com/authorize?" + new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    state,
  });
  res.redirect(url);
});

app.get("/callback", async (req, res) => {
  const { code, state, error } = req.query;
  if (error || state !== req.session.oauthState) {
    return res.redirect("/?error=auth_failed");
  }

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
  });

  try {
    const r = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!r.ok) throw new Error(`Token exchange failed: ${r.status}`);
    const data = await r.json();

    req.session.accessToken    = data.access_token;
    req.session.refreshToken   = data.refresh_token;
    req.session.accessTokenExp = Date.now() + Number(data.expires_in ?? 3600) * 1000;

    // Fetch user profile to store display name
    try {
      const me = await spotifyFetch(req.session, "v1/me");
      req.session.userId      = me.id;
      req.session.displayName = me.display_name || me.id || "Spotify User";
      req.session.avatar      = me.images?.[0]?.url || null;
    } catch (profileErr) {
      console.warn("Could not fetch profile:", profileErr.message);
      req.session.displayName = "Spotify User";
    }

    req.session.save(() => res.redirect("/"));
  } catch (e) {
    console.error(e);
    res.redirect("/?error=token_failed");
  }
});

app.get("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/"));
});

// ─── API: session status ──────────────────────────────────────────────────────

app.get("/api/me", (req, res) => {
  if (!req.session.accessToken) return res.json({ loggedIn: false });
  res.json({
    loggedIn: true,
    displayName: req.session.displayName,
    avatar: req.session.avatar,
    userId: req.session.userId,
  });
});

// ─── API: Spotify tools ──────────────────────────────────────────────────────

function requireAuth(req, res, next) {
  if (!req.session.refreshToken) return res.status(401).json({ error: "Not authenticated" });
  next();
}

// GET /api/top-tracks?time_range=long_term&limit=10
app.get("/api/top-tracks", requireAuth, async (req, res) => {
  try {
    const { time_range = "long_term", limit = 10 } = req.query;
    const data = await spotifyFetch(req.session, `v1/me/top/tracks?time_range=${time_range}&limit=${limit}`);
    const tracks = (data.items ?? []).map(t => ({
      name: t.name,
      artists: t.artists.map(a => a.name).join(", "),
      album: t.album.name,
      image: t.album.images?.[1]?.url || t.album.images?.[0]?.url,
      uri: t.uri,
      id: t.id,
      preview_url: t.preview_url,
      external_url: t.external_urls?.spotify,
    }));
    res.json({ tracks });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/search  { q, limit }
app.post("/api/search", requireAuth, async (req, res) => {
  try {
    const { q, limit = 10 } = req.body;
    const data = await spotifyFetch(req.session, `v1/search?type=track&limit=${limit}&q=${encodeURIComponent(q)}`);
    const tracks = (data.tracks?.items ?? []).map(t => ({
      name: t.name,
      artists: t.artists.map(a => a.name).join(", "),
      album: t.album.name,
      image: t.album.images?.[1]?.url || t.album.images?.[0]?.url,
      uri: t.uri,
      id: t.id,
      preview_url: t.preview_url,
      external_url: t.external_urls?.spotify,
    }));
    res.json({ tracks });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/playlist/create  { name, description, public }
app.post("/api/playlist/create", requireAuth, async (req, res) => {
  try {
    const { name, description = "Created via Spotify Web App", public: isPublic = false } = req.body;
    const playlist = await spotifyFetch(
      req.session,
      `v1/users/${encodeURIComponent(req.session.userId)}/playlists`,
      "POST",
      { name, description, public: isPublic }
    );
    res.json({
      id: playlist.id,
      name: playlist.name,
      url: playlist.external_urls?.spotify,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/playlist/add  { playlistId, uris }
app.post("/api/playlist/add", requireAuth, async (req, res) => {
  try {
    const { playlistId, uris } = req.body;
    await spotifyFetch(req.session, `v1/playlists/${encodeURIComponent(playlistId)}/tracks`, "POST", { uris });
    res.json({ success: true, added: uris.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, () => console.log(`Server running at http://localhost:${PORT}`));