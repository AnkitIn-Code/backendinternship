const express = require('express');
const router  = express.Router();
const https   = require('https');

const TALENTD_BASE = 'https://brain.talentd.in/api';

/**
 * Helper to fetch from Talentd API
 */
function fetchFromTalentd(path) {
  return new Promise((resolve, reject) => {
    const url = `${TALENTD_BASE}${path}`;
    const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 InterGuide-Internships/1.0' } }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch (e) {
          reject(new Error('Invalid JSON from Talentd API'));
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


/**
 * Format a Talentd job item into the standardized Internship schema
 * expected by Dashboard, Recommendations, Tracker, and Modals.
 */
function formatTalentdInternship(job) {
  const city  = job.locations?.[0]?.city || '';
  const state = job.locations?.[0]?.state?.label || '';
  const loc   = city && state ? `${city}, ${state}` : (city || state || 'Remote / India');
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
  const stipendVal = parseInt(job.salary_range?.min || job.salary_range?.max || 0, 10);

  return {
    _id:             String(job.id),
    id:              job.id,
    title:           job.title || job.role,
    role:            job.role || job.title,
    company: {
      name:          job.company?.name || job.company?.company_name || 'Hiring Company',
      logo:          logoUrl,
    },
    companyName:     job.company?.name || job.company?.company_name || 'Hiring Company',
    companyLogo:     logoUrl,
    location:        loc,
    isRemote:        Array.isArray(job.employment_type) && job.employment_type.some(t => String(t).toLowerCase().includes('remote')),
    domain:          job.company?.company_category || 'Technology',
    stipend:         stipendVal || null,
    stipendFormatted: stipendVal ? `₹${stipendVal.toLocaleString('en-IN')}/mo` : 'Not Disclosed',
    duration:        '3-6 Months',
    url:             job.apply_link || job.link,
    apply_link:      job.apply_link || job.link,
    requiredSkills:  Array.isArray(job.skills) ? job.skills : [],
    skills:          Array.isArray(job.skills) ? job.skills : [],
    description:     job.content || job.excerpt || '',
    postedAt:        job.date?.published || new Date().toISOString(),
    source:          'Talentd',
    sourceType:      'talentd',
    isAdzuna:        false,
  };
}

/**
 * Calculate matching percentage against user skills
 */
function scoreForSkills(internship, userSkills = []) {
  if (!userSkills || !userSkills.length) return 0;
  const required = (internship.requiredSkills || []).map(s => String(s).toLowerCase());
  if (!required.length) return 50;
  const matched = userSkills.filter(s => {
    const sLow = String(s).toLowerCase();
    return required.some(r => r.includes(sLow) || sLow.includes(r));
  });
  const ratio = matched.length / Math.max(1, required.length);
  return Math.min(100, Math.max(40, Math.round(ratio * 100)));
}

/* ─── GET /api/internships ─────────────────────────────────────────── */
router.get('/', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 50;
    const page  = parseInt(req.query.page, 10) || 1;
    const { body } = await fetchFromTalentd(`/v1/jobs/postings?job_type=Internship&page=${page}&per_page=${limit}`);
    const jobs = Array.isArray(body?.jobs) ? body.jobs.map(formatTalentdInternship) : [];
    res.json({ success: true, data: jobs, internships: jobs });
  } catch (err) {
    console.error('[/internships] error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch internships from Talentd' });
  }
});

/* ─── GET /api/internships/latest ─────────────────────────────────── */
// Returns live internships from Talentd scored against user's skills & preferences
router.get('/latest', async (req, res) => {
  try {
    const limit         = parseInt(req.query.limit, 10) || 100;
    const skillsParam   = req.query.skills || '';
    const userSkills    = skillsParam ? skillsParam.split(',').map(s => s.trim()).filter(Boolean) : [];
    const locationParam = req.query.locations || req.query.location || '';
    const domainParam   = req.query.domain || req.query.sector || '';

    // Fetch pool of live internships from Talentd (up to 100)
    const { body } = await fetchFromTalentd(`/v1/jobs/postings?job_type=Internship&per_page=100`);
    let results = Array.isArray(body?.jobs) ? body.jobs.map(formatTalentdInternship) : [];

    // 1. Filter by Preferred Locations if specified (unless just "Pan India")
    if (locationParam) {
      const locList = locationParam.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      const isPanIndiaOnly = locList.length === 1 && locList[0] === 'pan india';
      if (!isPanIndiaOnly && locList.length > 0) {
        const filteredLocs = results.filter(item => {
          if (item.isRemote && locList.some(l => l.includes('remote'))) return true;
          const itemLoc = (item.location || '').toLowerCase();
          return locList.some(l => l !== 'pan india' && (itemLoc.includes(l) || l.includes(itemLoc)));
        });
        if (filteredLocs.length > 0) {
          results = filteredLocs;
        }
      }
    }

    // 2. Filter by Target Domain if specified (and not "All Sectors")
    if (domainParam && domainParam.toLowerCase() !== 'all sectors' && domainParam.trim().length > 0) {
      const dLow = domainParam.toLowerCase();
      const filteredDomain = results.filter(item => {
        const itemDomain = (item.domain || '').toLowerCase();
        const itemTitle  = (item.title || item.role || '').toLowerCase();
        return itemDomain.includes(dLow) || dLow.includes(itemDomain) || itemTitle.includes(dLow);
      });
      if (filteredDomain.length > 0) {
        results = filteredDomain;
      }
    }

    // 3. Apply skill scoring
    results = results.map(item => {
      const matchScore = scoreForSkills(item, userSkills);
      return {
        ...item,
        matchScore,
        matchPercentage: matchScore,
      };
    });

    if (userSkills.length > 0) {
      results.sort((a, b) => b.matchScore - a.matchScore);
    }

    const totalAvailable = body?.meta?.total_jobs || 1468;

    res.json({
      success: true,
      internships: results.slice(0, limit),
      total: results.length,
      totalMatches: results.length,
      totalAvailable
    });
  } catch (err) {
    console.error('[/internships/latest] error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch latest internships from Talentd' });
  }
});

/* ─── GET /api/internships/discover ───────────────────────────────── */
// Paginated discover route using Talentd
router.get('/discover', async (req, res) => {
  try {
    const limit  = parseInt(req.query.limit, 10)  || 9;
    const page   = parseInt(req.query.page, 10)   || 1;
    const skills = req.query.skills ? req.query.skills.split(',').map(s => s.trim()).filter(Boolean) : [];
    const search = req.query.search || '';

    const params = new URLSearchParams();
    params.set('job_type', 'Internship');
    params.set('page', String(page));
    params.set('per_page', String(limit));
    if (search) params.set('search', search);

    const { body } = await fetchFromTalentd(`/v1/jobs/postings?${params.toString()}`);
    let paged = Array.isArray(body?.jobs) ? body.jobs.map(formatTalentdInternship) : [];

    paged = paged.map(item => {
      const matchScore = scoreForSkills(item, skills);
      return {
        ...item,
        matchScore,
        matchPercentage: matchScore,
      };
    });

    const meta = body?.meta || {};
    const total = meta.total_jobs || paged.length;
    const totalPages = meta.total_pages || Math.max(1, Math.ceil(total / limit));

    res.json({
      success:     true,
      internships: paged,
      data:        paged,
      pagination: {
        total,
        page,
        limit,
        pages:    totalPages,
        hasNext:  page < totalPages,
        hasPrev:  page > 1,
      },
    });
  } catch (err) {
    console.error('[/internships/discover] error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to discover internships from Talentd' });
  }
});

/* ─── POST /api/internships/refresh ───────────────────────────────── */
router.post('/refresh', async (req, res) => {
  try {
    const { body } = await fetchFromTalentd(`/v1/jobs/postings?job_type=Internship&per_page=30`);
    const results = Array.isArray(body?.jobs) ? body.jobs.map(formatTalentdInternship) : [];
    res.json({ success: true, message: 'Refreshed live from Talentd', internships: results });
  } catch (err) {
    console.error('[/internships/refresh] error:', err.message);
    res.status(500).json({ success: false, message: 'Refresh failed: ' + err.message });
  }
});

module.exports = router;
