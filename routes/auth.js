const express = require("express");
const router = express.Router();
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const User = require("../models/User");

const MIN_JWT_SECRET_LENGTH = 32;
const TOKEN_EXPIRY = "10h"; // Within 8-12h window
const LOGIN_WINDOW_MS = Number(process.env.LOGIN_RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = Number(process.env.LOGIN_RATE_LIMIT_MAX) || 10;

// In-memory fixed-window rate limiter per IP (single-instance memory in serverless deployments)
const loginAttempts = new Map();
const MAX_LOGIN_ATTEMPTS_TRACKED = 5000;
let lastPruneAt = 0;

function pruneExpiredLoginAttempts(now = Date.now()) {
  for (const [ip, entry] of loginAttempts.entries()) {
    if (!entry || now > entry.resetAt) {
      loginAttempts.delete(ip);
    }
  }
  lastPruneAt = now;
}

function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (typeof secret !== "string" || secret.trim().length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(
      `JWT_SECRET must be configured in environment and at least ${MIN_JWT_SECRET_LENGTH} characters long.`
    );
  }
  return secret;
}

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function loginRateLimiter(req, res, next) {
  const now = Date.now();
  if (loginAttempts.size > MAX_LOGIN_ATTEMPTS_TRACKED || now - lastPruneAt > 60000) {
    pruneExpiredLoginAttempts(now);
  }
  const ip = getClientIp(req);
  const maxAttempts = Number(process.env.LOGIN_RATE_LIMIT_MAX) || LOGIN_MAX_ATTEMPTS;
  const windowMs = Number(process.env.LOGIN_RATE_LIMIT_WINDOW_MS) || LOGIN_WINDOW_MS;

  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + windowMs });
    return next();
  }

  if (entry.count >= maxAttempts) {
    const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    res.set("Retry-After", String(retryAfterSec));
    return res.status(429).json({
      error: "Too many login attempts. Please try again later.",
    });
  }

  entry.count += 1;
  return next();
}

function clearLoginRateLimit() {
  loginAttempts.clear();
}

function extractBearerToken(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== "string" || !authHeader.trim()) return null;
  if (authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }
  return authHeader.trim();
}

function requireAdmin(req, res, next) {
  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({ error: "Authentication required" });
  }

  let secret;
  try {
    secret = getJwtSecret();
  } catch (err) {
    return res.status(500).json({ error: "Server authentication misconfiguration" });
  }

  try {
    const decoded = jwt.verify(token, secret);
    if (!decoded || decoded.role !== "admin" || decoded.username !== "admin") {
      return res.status(401).json({ error: "Admin authorization required" });
    }
    req.admin = decoded;
    return next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

// Admin Login (no signup endpoint)
router.post("/login", loginRateLimiter, async (req, res) => {
  const { username, password } = req.body || {};

  if (typeof username !== "string" || typeof password !== "string") {
    return res.status(400).json({ error: "Username and password must be strings." });
  }

  const trimmedUsername = username.trim();
  if (!trimmedUsername || !password) {
    return res.status(400).json({ error: "Username and password are required." });
  }

  if (trimmedUsername !== "admin") {
    return res.status(401).json({ error: "Invalid credentials" });
  }

  let secret;
  try {
    secret = getJwtSecret();
  } catch (err) {
    return res.status(500).json({ error: "Server authentication misconfiguration" });
  }

  try {
    const user = await User.findOne({ username: "admin" });
    if (!user) {
      return res.status(401).json({ error: "Invalid credentials" });
    }

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      return res.status(401).json({ error: "Invalid credentials" });
    }

    const token = jwt.sign(
      { id: user._id.toString(), username: user.username, role: "admin" },
      secret,
      { expiresIn: TOKEN_EXPIRY }
    );

    return res.json({ token, username: user.username, expiresIn: TOKEN_EXPIRY });
  } catch (err) {
    return res.status(500).json({ error: "Authentication error" });
  }
});

// Verify admin token
router.get("/verify", requireAdmin, (req, res) => {
  res.json({
    valid: true,
    userId: req.admin.id,
    username: req.admin.username,
    role: req.admin.role,
  });
});

module.exports = router;
module.exports.requireAdmin = requireAdmin;
module.exports.getJwtSecret = getJwtSecret;
module.exports.clearLoginRateLimit = clearLoginRateLimit;
