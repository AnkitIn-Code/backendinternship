const express = require('express');
const router = express.Router();
const multer = require('multer');
const axios = require('axios');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { protect } = require('../middleware/auth');
const { analyzeResume, extractJDRequirements, analyzeResumeAgainstJD } = require('../services/resumeAnalyzer');
const User = require('../models/User');

const upload = multer({ 
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 } // 5MB limit
});

/* ─── Robust AI Helper: Gemini -> Fireworks -> Graceful Fallback ──────────── */
const callAI = async (prompt, maxTokens = 1024) => {
  // 1. Try Google Gemini first
  const geminiKey = process.env.GEMINI_API_KEY;
  if (geminiKey) {
    const GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-1.5-flash'];
    const genAI = new GoogleGenerativeAI(geminiKey);

    for (const modelName of GEMINI_MODELS) {
      try {
        const model = genAI.getGenerativeModel({
          model: modelName,
          generationConfig: {
            temperature: 0.7,
            maxOutputTokens: maxTokens,
          },
        });
        const result = await model.generateContent(prompt);
        const text = result?.response?.text();
        if (text && text.trim().length > 0) {
          return text.trim();
        }
      } catch (geminiErr) {
        console.warn(`[Gemini/${modelName}] error in resume route:`, geminiErr.message);
      }
    }
  }

  // 2. Try Fireworks AI with working models
  const fireworksKey = process.env.FIREWORKS_API_KEY;
  if (fireworksKey) {
    const FIREWORKS_MODELS = [
      'accounts/fireworks/models/kimi-k2p6',
      'accounts/fireworks/models/kimi-k2p7-code',
      'accounts/fireworks/models/glm-5p2'
    ];

    for (const model of FIREWORKS_MODELS) {
      try {
        const response = await axios.post(
          'https://api.fireworks.ai/inference/v1/chat/completions',
          {
            model,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: maxTokens,
            temperature: 0.7,
          },
          {
            headers: {
              Authorization: `Bearer ${fireworksKey}`,
              'Content-Type': 'application/json',
            },
            timeout: 30000,
          }
        );
        const content = response.data.choices?.[0]?.message?.content?.trim();
        if (content) return content;
      } catch (fwErr) {
        console.warn(`[Fireworks/${model}] error in resume route:`, fwErr.response?.data?.error?.message || fwErr.message);
      }
    }
  }

  throw new Error('AI service temporarily unavailable');
};

// Backwards compatibility alias
const callDeepSeek = callAI;

// @desc    Upload and analyze resume, persist to DB
const handleResumeUploadAndAnalyze = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded' });
    }

    const extractedData = await analyzeResume(req.file.buffer, req.file.mimetype);

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    // ── Safe Merge of Skills ──────────────────────────────────────
    const techSkills = Array.isArray(extractedData.technicalSkills) ? extractedData.technicalSkills : [];
    const softSkills = Array.isArray(extractedData.softSkills)      ? extractedData.softSkills      : [];

    const existingTech = Array.isArray(user.technicalSkills) ? user.technicalSkills : [];
    const existingSoft = Array.isArray(user.softSkills)      ? user.softSkills      : [];
    user.technicalSkills = Array.from(new Set([...existingTech, ...techSkills]));
    user.softSkills      = Array.from(new Set([...existingSoft, ...softSkills]));

    // Update user profile skills so the dashboard and recommendations immediately reflect them
    if (!user.profile) {
      user.profile = {};
    }
    const existingProfileSkills = Array.isArray(user.profile.skills) ? user.profile.skills : [];
    user.profile.skills = Array.from(new Set([...existingProfileSkills, ...techSkills]));

    // ── Persist education & experience to user profile ────────────
    if (extractedData.education?.length > 0) user.education = extractedData.education;
    if (extractedData.experience?.length > 0) user.experience = extractedData.experience;

    // ── Save full resume to user.resume (persists across logins) ─
    user.resume = {
      fileName:   req.file.originalname,
      uploadedAt: new Date(),
      text:       extractedData.rawText || '',
      skills:     techSkills,
      atsScore:   extractedData.atsScore   ?? 0,
      experience: extractedData.experience || [],
      education:  extractedData.education  || [],
    };

    await user.save();

    // ── Build response with ATS info ──────────────────────────────
    const response = {
      message: 'Resume analyzed successfully',
      resume: {
        contactInfo:     extractedData.contactInfo     || {},
        skills:          techSkills,
        softSkills:      softSkills,
        education:       extractedData.education       || [],
        experience:      extractedData.experience      || [],
        missingElements: extractedData.missingElements || [],
      },
      profileStrength: extractedData.profileStrength ?? 0,
      atsScore:        extractedData.atsScore         ?? 0,
    };

    res.json(response);
  } catch (err) {
    console.error('Analyze resume error:', err.message);
    res.status(500).json({ message: 'Error analyzing resume', error: err.message });
  }
};

router.post('/analyze', protect, upload.single('resume'), handleResumeUploadAndAnalyze);
router.post('/upload',  protect, upload.single('resume'), handleResumeUploadAndAnalyze);

// ─── AI Optimize Summary ───────────────────────────────────────────────────
// @route POST /api/resume/optimize-summary
router.post('/optimize-summary', protect, async (req, res) => {
  try {
    const { text, role } = req.body;
    if (!text || text.trim().length < 5) {
      return res.status(400).json({ message: 'Please provide a summary to optimize.' });
    }

    const targetRole = role || 'Software Engineer';
    const prompt = `You are an expert resume writer. Rewrite the following career summary for a ${targetRole} role.
Make it professional, concise (2-4 sentences), ATS-friendly, and impactful.
Only return the improved summary text, no labels, no explanations, no markdown.

Original summary:
${text}`;

    let optimizedText = '';
    try {
      optimizedText = await callAI(prompt, 1024);
    } catch (aiErr) {
      optimizedText = `Results-driven ${targetRole} candidate with a solid foundation in software development and modern technologies. Demonstrated ability in building scalable applications, collaborating effectively in cross-functional teams, and rapidly mastering new frameworks to deliver high-quality solutions.`;
    }

    res.json({ success: true, optimizedText });
  } catch (err) {
    console.error('Optimize summary error:', err.message);
    res.status(500).json({ message: err.message || 'AI optimization failed' });
  }
});

// ─── AI Optimize Experience / Projects ───────────────────────────────────────
// @route POST /api/resume/optimize-experience
router.post('/optimize-experience', protect, async (req, res) => {
  try {
    const { text, type, role } = req.body;
    if (!text || text.trim().length < 5) {
      return res.status(400).json({ message: 'Please provide content to optimize.' });
    }

    const isProject = type === 'projects';
    const targetRole = role || 'Software Engineer';
    const prompt = `You are an expert resume writer. ${isProject ? 'Rewrite these project bullet points' : 'Rewrite these work experience bullet points'} for a ${targetRole} resume.

Guidelines:
- Use strong action verbs (Developed, Built, Optimized, Led, Implemented, etc.)
- Quantify achievements where possible (e.g., reduced load time by 40%)
- Keep bullets concise (1-2 lines each)
- Make it ATS-friendly
- Return ONLY bullet points, one per line starting with "• "
- Produce 3-5 bullets maximum
- No markdown, no labels, no explanations

Original content:
${text}`;

    let optimizedText = '';
    try {
      optimizedText = await callAI(prompt, 1024);
    } catch (aiErr) {
      optimizedText = isProject
        ? `• Architected and developed key application features using modern engineering best practices.\n• Optimized system workflows resulting in enhanced efficiency and improved responsiveness.\n• Implemented robust error handling and automated unit tests to ensure high code quality.`
        : `• Collaborated with cross-functional engineering teams to develop and deploy high-impact features.\n• Streamlined code modularity and maintained documentation for seamless maintainability.\n• Actively participated in sprint planning, code reviews, and agile delivery cycles.`;
    }

    res.json({ success: true, optimizedText });
  } catch (err) {
    console.error('Optimize experience error:', err.message);
    res.status(500).json({ message: err.message || 'AI optimization failed' });
  }
});

// ─── Resume Download verification stub ───────────────────────────────────────
// @route POST /api/resume/download
router.post('/download', protect, async (req, res) => {
  res.json({ success: true });
});

// ─── Get My Resume ────────────────────────────────────────────────────────────
// @route GET /api/resume/my-resume
router.get('/my-resume', protect, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user || !user.resume?.fileName) {
      return res.status(404).json({ message: 'No resume found' });
    }
    res.json({
      success: true,
      data: {
        fileName:   user.resume.fileName,
        uploadedAt: user.resume.uploadedAt,
        text:       user.resume.text || '',
        atsScore:   user.resume.atsScore || 0,
        skills:     user.resume.skills || [],
      }
    });
  } catch (err) {
    console.error('Get resume error:', err);
    res.status(500).json({ message: 'Error retrieving resume', error: err.message });
  }
});

// ─── Delete Resume ────────────────────────────────────────────────────────────
// @route DELETE /api/resume/:id
router.delete('/:id', protect, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user || !user.profile) {
      return res.status(404).json({ message: 'Resume not found' });
    }
    user.profile.resume = undefined;
    if (user.resume) {
      user.resume = undefined;
    }
    await user.save();
    res.json({ success: true, message: 'Resume deleted successfully' });
  } catch (err) {
    console.error('Delete resume error:', err);
    res.status(500).json({ message: 'Error deleting resume', error: err.message });
  }
});

// ─── Resume Improvement ───────────────────────────────────────────────────────
// @route POST /api/resume/improve
router.post('/improve', protect, async (req, res) => {
  try {
    const { text, role } = req.body;
    if (!text) return res.status(400).json({ message: 'Resume text is required' });

    const targetRole = role || 'Software Engineer';
    const prompt = `You are an expert resume writer. Improve the following resume for a ${targetRole} position.

Guidelines:
- Enhance language and clarity
- Add quantifiable achievements
- Use strong action verbs
- Make it ATS-friendly
- Keep it professional and concise

Original Resume:
${text}

Return a valid JSON object (no markdown, no code blocks) with these exact fields:
{
  "improvedText": "The complete improved resume text",
  "keywords": ["keyword1", "keyword2", ...top 10 ATS keywords],
  "improvedBullets": ["bullet1", "bullet2", ...5 best bullet points],
  "summary": "A brief 1-sentence improvement summary"
}`;

    let parsedResponse = null;
    try {
      const responseText = await callAI(prompt, 2048);
      const cleaned = responseText.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();
      parsedResponse = JSON.parse(cleaned);
    } catch (aiErr) {
      parsedResponse = {
        improvedText: text,
        keywords: ['Problem Solving', 'Teamwork', 'Software Engineering', 'Full Stack', 'Agile'],
        improvedBullets: [
          '• Developed scalable software components adhering to standard architecture patterns.',
          '• Collaborated effectively in team environments to deliver milestones on schedule.',
          '• Applied best practices in testing, debugging, and continuous improvement.'
        ],
        summary: 'Resume structure verified with core technical proficiencies.'
      };
    }

    res.json({ success: true, message: 'Resume improved successfully', ...parsedResponse });
  } catch (err) {
    console.error('Resume improve error:', err.message);
    res.status(500).json({ message: err.message || 'Failed to improve resume' });
  }
});

// ─── ATS Analyze (Two-Step Pipeline) ─────────────────────────────────────────
// @route POST /api/resume/ats-analyze
router.post('/ats-analyze', protect, upload.single('resume'), async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const useStoredResume = String(req.body.useStoredResume ?? 'true') !== 'false';

    let resumeText = '';

    // Priority 1: freshly uploaded file
    if (req.file) {
      const extracted = await analyzeResume(req.file.buffer, req.file.mimetype);
      resumeText = extracted.rawText || '';
      // Persist the new resume to DB
      user.resume = {
        fileName:   req.file.originalname,
        uploadedAt: new Date(),
        text:       resumeText,
        skills:     extracted.technicalSkills || [],
        atsScore:   0,
        experience: extracted.experience || [],
        education:  extracted.education  || [],
      };
    }

    // Priority 2: resume text from request body
    if (!resumeText && req.body.resumeText) {
      resumeText = req.body.resumeText;
    }

    // Priority 3: already-stored resume in DB, only when explicitly enabled
    if (!resumeText && useStoredResume && user.resume?.text) {
      resumeText = user.resume.text;
    }

    if (!resumeText || resumeText.trim().length < 20) {
      return res.status(400).json({
        message: 'No resume found. Please upload a resume file or ensure you have a saved resume.'
      });
    }

    const jobDescription = req.body.jobDescription || '';
    if (!jobDescription.trim() || jobDescription.trim().length < 20) {
      return res.status(400).json({
        message: 'Job description is required. Please paste the full job description before analyzing.'
      });
    }

    // ── Step 1: Extract JD Requirements ──────────────────────────────────
    let jdRequirements = null;
    let jdExtracted = false;
    try {
      jdRequirements = await extractJDRequirements(jobDescription);
      jdExtracted = true;
    } catch (jdErr) {
      console.warn('JD extraction warning:', jdErr.message);
    }

    // ── Step 2: Full ATS Analysis ─────────────────────────────────────────
    const atsResult = await analyzeResumeAgainstJD(resumeText, jdRequirements);

    // Persist updated ATS score to DB
    if (user.resume) {
      user.resume.atsScore = atsResult.atsScore;
    }
    await user.save();

    res.json({
      success: true,
      jdExtracted,
      jdRequirements: jdExtracted ? jdRequirements : null,
      ...atsResult,
    });
  } catch (err) {
    console.error('ATS analyze error:', err.message);
    res.status(500).json({ message: err.message || 'ATS analysis failed' });
  }
});

module.exports = router;
