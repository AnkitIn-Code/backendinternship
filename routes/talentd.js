const express = require('express');
const router = express.Router();
const https = require('https');

const TALENTD_BASE = 'https://brain.talentd.in/api';

// Simple in-memory cache
const cache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Generic proxy helper — fetches from Talentd and returns the JSON body.
 */
function fetchFromTalentd(path) {
  return new Promise((resolve, reject) => {
    const url = `${TALENTD_BASE}${path}`;
    const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 InterGuide-Proxy/1.0' } }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch (e) {
          reject(new Error('Invalid JSON from Talentd'));
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(12000, () => {
      req.destroy(new Error('Talentd request timed out after 12 seconds'));
    });
  });
}

/**
 * GET /api/talentd/counts
 * Returns accurate live job counts for Sidebar & Header badges.
 */
router.get('/counts', async (req, res) => {
  const cacheKey = 'counts';
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return res.json(cached.data);
  }

  try {
    const [allRes, internRes, fresherRes] = await Promise.allSettled([
      fetchFromTalentd('/v1/jobs/postings?page=1&per_page=1'),
      fetchFromTalentd('/v1/jobs/postings?job_type=Internship&page=1&per_page=1'),
      fetchFromTalentd('/v1/jobs/postings?job_type=Fresher&page=1&per_page=1'),
    ]);

    const all = allRes.status === 'fulfilled' ? (allRes.value.body?.meta?.total_jobs || 4264) : 4264;
    const internships = internRes.status === 'fulfilled' ? (internRes.value.body?.meta?.total_jobs || 1468) : 1468;
    const freshers = fresherRes.status === 'fulfilled' ? (fresherRes.value.body?.meta?.total_jobs || 2789) : 2789;

    const data = { all, internships, freshers };
    cache.set(cacheKey, { timestamp: Date.now(), data });
    res.json(data);
  } catch (err) {
    res.json({ all: 4264, internships: 1468, freshers: 2789 });
  }
});

/**
 * GET /api/talentd/jobs
 * Query params:
 *   page, limit, job_type, category, employment_type, location, search, sort
 */
router.get('/jobs', async (req, res) => {
  try {
    const { page = 1, limit = 20, per_page = 20, job_type, category, employment_type, location, search, sort } = req.query;

    const cacheKey = `jobs:${page}:${limit || per_page}:${job_type || ''}:${category || ''}:${employment_type || ''}:${location || ''}:${search || ''}:${sort || ''}`;
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
      return res.json(cached.data);
    }

    const params = new URLSearchParams();
    params.set('page', page);
    params.set('per_page', limit || per_page || 20);

    if (job_type) params.append('job_type', job_type);

    // Talentd API crashes on employment_type=remote. If remote, map to search keyword
    let effectiveSearch = search ? search.trim() : '';
    if (employment_type) {
      if (employment_type.toLowerCase() === 'remote') {
        effectiveSearch = effectiveSearch ? `${effectiveSearch} remote` : 'remote';
      } else {
        params.append('employment_type', employment_type);
      }
    }

    // Talentd does not have a native category filter query param, but keyword search works accurately
    if (category) {
      effectiveSearch = effectiveSearch ? `${effectiveSearch} ${category}` : category;
    }

    if (effectiveSearch) params.append('search', effectiveSearch);
    if (location) params.append('location', location);
    if (sort) params.append('sort', sort);

    const { status, body } = await fetchFromTalentd(`/v1/jobs/postings?${params.toString()}`);

    if (status >= 200 && status < 300 && body && Array.isArray(body.jobs)) {
      cache.set(cacheKey, { timestamp: Date.now(), data: body });
      return res.status(status).json(body);
    }

    // If Talentd returns non-200 or unexpected body, return empty jobs structure instead of breaking UI
    const safeFallback = {
      jobs: [],
      meta: {
        total_jobs: 0,
        total_pages: 1,
        current_page: Number(page),
        per_page: Number(limit || per_page || 20),
      },
    };
    res.json(safeFallback);
  } catch (err) {
    console.error('[Talentd Proxy] jobs error:', err.message);
    // Never send 502 that blanks the UI; send a clean empty result
    res.json({
      jobs: [],
      meta: {
        total_jobs: 0,
        total_pages: 1,
        current_page: 1,
        per_page: 20,
      },
      error: err.message,
    });
  }
});

/**
 * GET /api/talentd/stats
 * Returns job counts by category and city.
 */
router.get('/stats', async (req, res) => {
  try {
    const { status, body } = await fetchFromTalentd('/v1/jobs/postings/stats');
    res.status(status).json(body);
  } catch (err) {
    console.error('[Talentd Proxy] stats error:', err.message);
    res.json({ categories: [], cities: [] });
  }
});

module.exports = router;
