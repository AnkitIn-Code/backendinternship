const express = require('express');
const router  = express.Router();
const https   = require('https');
const auth    = require('../middleware/auth');
const SavedJob = require('../models/SavedJob');

const TALENTD_BASE = 'https://brain.talentd.in/api';

// Cache for search queries (10 minutes)
const cache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;

function fetchFromTalentd(path) {
  return new Promise((resolve, reject) => {
    const url = `${TALENTD_BASE}${path}`;
    const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 InterGuide-Jobs/1.0' } }, (res) => {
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
    // Hard timeout: abort if Talentd doesn't respond within 12 seconds
    req.setTimeout(12000, () => {
      req.destroy(new Error('Talentd request timed out after 12 seconds'));
    });
  });
}

function formatSalary(salaryRange) {
  if (!salaryRange) return 'Not specified';
  const min = parseInt(salaryRange.min, 10);
  const max = parseInt(salaryRange.max, 10);
  if (!min && !max) return 'Not specified';
  if (min && max && min !== max) return `₹${(min/100000).toFixed(1)}L – ₹${(max/100000).toFixed(1)}L PA`;
  if (min) return `₹${(min/100000).toFixed(1)}L PA`;
  return 'Not specified';
}

/**
 * GET /api/jobs/search
 * Replaced all third-party scrapers (Adzuna, RapidAPI, Jooble, Findwork)
 * with Talentd API.
 */
router.get('/search', async (req, res) => {
  try {
    let { role = '', location = '', type = '' } = req.query;
    const cacheKey = `${role.toLowerCase()}|${location.toLowerCase()}|${type.toLowerCase()}`;
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
      return res.json({ success: true, count: cached.jobs.length, jobs: cached.jobs, fromCache: true });
    }

    const params = new URLSearchParams({ per_page: '30' });
    if (role)     params.set('search', role);
    if (location) params.set('location', location);
    if (type)     params.set('employment_type', type);

    const { body } = await fetchFromTalentd(`/v1/jobs/postings?${params.toString()}`);
    const rawJobs = Array.isArray(body?.jobs) ? body.jobs : [];

    const mappedJobs = rawJobs.map(job => {
      const city = job.locations?.[0]?.city || '';
      const state = job.locations?.[0]?.state?.label || '';
      const loc = city && state ? `${city}, ${state}` : (city || state || 'India');
      let logoUrl = null;
      if (job.company?.company_website) {
        try {
          const parsed = new URL(job.company.company_website.startsWith('http') ? job.company.company_website : `https://${job.company.company_website}`);
          const domain = parsed.hostname.replace(/^www\./, '');
          if (domain && domain.includes('.')) {
            logoUrl = `https://www.google.com/s2/favicons?domain=${domain}&sz=128`;
          }
        } catch (_) {}
      }

      return {
        id:          job.id,
        title:       job.title || job.role,
        company:     job.company?.name || job.company?.company_name || 'Hiring Company',
        location:    loc,
        type:        (job.job_type || []).join(', ') || (job.employment_type || []).join(', ') || 'Full-time',
        salary:      formatSalary(job.salary_range),
        link:        job.apply_link || job.link,
        snippet:     (job.excerpt || job.content || '').replace(/<[^>]+>/g, '').slice(0, 220),
        source:      'Talentd',
        logo:        logoUrl,
        skills:      job.skills || [],
        postedAt:    job.date?.published || new Date().toISOString(),
      };
    });

    cache.set(cacheKey, { timestamp: Date.now(), jobs: mappedJobs });

    res.json({
      success:    true,
      totalCount: mappedJobs.length,
      count:      mappedJobs.length,
      jobs:       mappedJobs,
    });
  } catch (error) {
    console.error('Job Search Error:', error.message);
    res.status(500).json({ message: 'Error fetching jobs from Talentd', error: error.message });
  }
});

/* ─── Saved Jobs (MongoDB) ─────────────────────────────────────────── */
router.get('/saved', auth.protect, async (req, res) => {
  try {
    const currentId = req.user._id;
    if (currentId === (process.env.SUPER_ADMIN_ID || 'super_admin')) {
      return res.status(200).json({ success: true, count: 0, jobs: [], savedJobs: [] });
    }
    const savedJobs = await SavedJob.find({ userId: currentId }).sort({ createdAt: -1 });
    res.status(200).json({
      success: true,
      count: savedJobs.length,
      jobs: savedJobs.map(sj => sj.jobData),
      savedJobs: savedJobs
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/save', auth.protect, async (req, res) => {
  try {
    const { job } = req.body;
    if (!job) return res.status(400).json({ success: false, message: 'Job data required' });
    const jobId = String(job.id || job.link || `${job.title}-${job.company}`).replace(/\s+/g, '-').toLowerCase();
    const currentId = req.user._id;
    if (currentId === (process.env.SUPER_ADMIN_ID || 'super_admin')) {
      return res.status(400).json({ success: false, message: 'Super Admin cannot save jobs' });
    }
    const newSavedJob = await SavedJob.findOneAndUpdate(
      { userId: currentId, jobId },
      { jobData: job },
      { upsert: true, new: true }
    );
    res.status(200).json({ success: true, savedJob: newSavedJob });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.delete('/unsave', auth.protect, async (req, res) => {
  try {
    const { jobId } = req.body;
    if (!jobId) return res.status(400).json({ success: false, message: 'jobId is required' });
    const currentId = req.user._id;
    if (currentId === (process.env.SUPER_ADMIN_ID || 'super_admin')) {
      return res.status(400).json({ success: false, message: 'Super Admin has no saved jobs' });
    }
    await SavedJob.findOneAndDelete({ userId: currentId, jobId });
    res.status(200).json({ success: true, message: 'Job removed from saved list' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
