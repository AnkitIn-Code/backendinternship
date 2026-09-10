const pdfParse = require('pdf-parse');
const mammoth  = require('mammoth');
const axios    = require('axios');
const { GoogleGenerativeAI } = require('@google/generative-ai');

/* ─── Tech & Soft Skills Dictionaries for Heuristic Fallback ─────────────── */
const TECH_SKILLS_DICTIONARY = [
  'JavaScript', 'TypeScript', 'Python', 'Java', 'C++', 'C#', 'C', 'Go', 'Golang', 'Rust', 'PHP', 'Ruby', 'Swift', 'Kotlin', 'Dart',
  'React', 'React.js', 'Next.js', 'Vue', 'Vue.js', 'Angular', 'Svelte', 'HTML', 'HTML5', 'CSS', 'CSS3', 'Tailwind', 'Tailwind CSS', 'Bootstrap', 'Sass', 'SCSS',
  'Node.js', 'Express', 'Express.js', 'NestJS', 'FastAPI', 'Django', 'Flask', 'Spring', 'Spring Boot', 'ASP.NET', '.NET',
  'SQL', 'MySQL', 'PostgreSQL', 'Postgres', 'MongoDB', 'Redis', 'SQLite', 'Oracle', 'Cassandra', 'DynamoDB', 'Firebase', 'Supabase',
  'Git', 'GitHub', 'GitLab', 'Docker', 'Kubernetes', 'AWS', 'Amazon Web Services', 'Azure', 'GCP', 'Google Cloud', 'Linux', 'Ubuntu', 'Nginx', 'Apache', 'CI/CD', 'Jenkins', 'Terraform',
  'REST', 'RESTful API', 'GraphQL', 'gRPC', 'WebSockets', 'Microservices',
  'Machine Learning', 'Deep Learning', 'Data Science', 'Pandas', 'NumPy', 'Scikit-Learn', 'TensorFlow', 'PyTorch', 'Computer Vision', 'NLP', 'Natural Language Processing',
  'Data Structures', 'Algorithms', 'OOP', 'Object Oriented Programming', 'Unit Testing', 'Jest', 'Mocha', 'Cypress', 'Selenium'
];

const SOFT_SKILLS_DICTIONARY = [
  'Communication', 'Teamwork', 'Collaboration', 'Problem Solving', 'Critical Thinking', 'Adaptability',
  'Time Management', 'Leadership', 'Work Ethic', 'Creativity', 'Attention to Detail', 'Agile', 'Scrum'
];

/* ─── Extract raw text from buffer ────────────────────────────────────── */
const extractText = async (fileBuffer, mimeType) => {
  const buf = Buffer.isBuffer(fileBuffer) ? fileBuffer : Buffer.from(fileBuffer);

  if (mimeType === 'application/pdf') {
    try {
      const data = await pdfParse(buf);
      if (data?.text && data.text.trim().length > 10) {
        return data.text;
      }
    } catch (pdfErr) {
      console.warn('pdfParse failed, attempting text recovery:', pdfErr.message);
    }
  }

  if (
    mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    mimeType === 'application/msword'
  ) {
    try {
      const result = await mammoth.extractRawText({ buffer: buf });
      if (result?.value && result.value.trim().length > 10) {
        return result.value;
      }
    } catch (docxErr) {
      console.warn('mammoth failed, attempting text recovery:', docxErr.message);
    }
  }

  // Fallback text extraction: check if utf8 string is readable
  try {
    const asText = buf.toString('utf8');
    if (asText && /[a-zA-Z0-9]/.test(asText) && asText.trim().length > 20) {
      return asText;
    }
  } catch (_) {}

  // Fallback 2: extract printable text chunks from binary
  try {
    const rawLatin = buf.toString('latin1');
    const chunks = rawLatin.match(/[a-zA-Z0-9.,@#+\-_\s]{4,}/g);
    if (chunks && chunks.join(' ').trim().length > 30) {
      return chunks.join(' ');
    }
  } catch (_) {}

  throw new Error('Unable to extract readable text from document. Please ensure it contains readable text.');
};

/* ─── Unified AI Caller: Gemini -> Fireworks ────────────────────────────── */
const callAI = async (prompt, maxTokens = 4096) => {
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
            temperature: 0.1,
            maxOutputTokens: maxTokens,
          },
        });
        const result = await model.generateContent(prompt);
        const text = result?.response?.text();
        if (text && text.trim().length > 0) {
          return text.trim();
        }
      } catch (geminiErr) {
        console.warn(`[Gemini/${modelName}] error:`, geminiErr.message);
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
            temperature: 0.1,
          },
          {
            headers: {
              Authorization: `Bearer ${fireworksKey}`,
              'Content-Type': 'application/json',
            },
            timeout: 60000,
          }
        );
        const content = response.data.choices?.[0]?.message?.content?.trim();
        if (content) return content;
      } catch (fwErr) {
        console.warn(`[Fireworks/${model}] error:`, fwErr.response?.data?.error?.message || fwErr.message);
      }
    }
  }

  throw new Error('No AI provider available or configured.');
};

/* ─── Strip markdown code fences ──────────────────────────────────────── */
const stripCodeFences = (text) =>
  (text || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

/* ─── Robust JSON fixer: tries to recover truncated/malformed JSON ──────── */
const tryParseJSON = (raw) => {
  if (!raw) return null;
  const cleaned = stripCodeFences(raw);

  // First attempt: direct parse
  try { return JSON.parse(cleaned); } catch (_) {}

  // Second attempt: extract the outermost {...} block
  const firstBrace = cleaned.indexOf('{');
  const lastBrace  = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try { return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)); } catch (_) {}
  }

  // Third attempt: try to close truncated JSON by appending closing braces
  if (firstBrace !== -1) {
    let partial = cleaned.slice(firstBrace);
    let opens   = 0;
    let arrOpen = 0;
    let inStr   = false;
    let escape  = false;
    for (const ch of partial) {
      if (escape) { escape = false; continue; }
      if (ch === '\\' && inStr) { escape = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === '{') opens++;
      if (ch === '}') opens--;
      if (ch === '[') arrOpen++;
      if (ch === ']') arrOpen--;
    }
    let patched = partial;
    if (inStr) patched += '"';
    patched += ']'.repeat(Math.max(0, arrOpen));
    patched += '}'.repeat(Math.max(0, opens));
    try { return JSON.parse(patched); } catch (_) {}
  }

  return null;
};

/* ─── High-Fidelity Heuristic Fallback Parser ────────────────────────────── */
const heuristicParseResume = (rawText) => {
  const text = rawText || '';

  // 1. Contact info extraction
  const emailMatch = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/i);
  const phoneMatch = text.match(/(?:\+?\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/);
  const linkedinMatch = text.match(/linkedin\.com\/in\/[a-zA-Z0-9_-]+/i);
  const githubMatch = text.match(/github\.com\/[a-zA-Z0-9_-]+/i);

  // 2. Name candidate
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
  let fullName = '';
  for (const line of lines.slice(0, 5)) {
    if (line.length > 2 && line.length < 40 && !line.includes('@') && !line.includes('http') && !/resume|curriculum|profile/i.test(line)) {
      fullName = line;
      break;
    }
  }

  // 3. Technical Skills matching
  const foundTech = new Set();
  for (const skill of TECH_SKILLS_DICTIONARY) {
    const escaped = skill.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
    const regex = new RegExp(`(^|[^a-zA-Z0-9_#+])${escaped}(?=[^a-zA-Z0-9_#+]|$)`, 'i');
    if (regex.test(text)) {
      foundTech.add(skill);
    }
  }

  // 4. Soft Skills matching
  const foundSoft = new Set();
  for (const skill of SOFT_SKILLS_DICTIONARY) {
    const escaped = skill.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
    const regex = new RegExp(`(^|[^a-zA-Z0-9_])${escaped}(?=[^a-zA-Z0-9_]|$)`, 'i');
    if (regex.test(text)) {
      foundSoft.add(skill);
    }
  }

  // 5. Section and scoring checks
  const hasContact = !!(emailMatch || phoneMatch);
  const hasEducation = /education|university|college|b\.tech|b\.e\.|bachelor|master|degree|institute/i.test(text);
  const hasExperience = /experience|internship|work|employment|project|developer|engineer/i.test(text);
  const hasProjects = /project|developed|built|portfolio|github/i.test(text);

  let atsScore = 40;
  if (hasContact) atsScore += 15;
  if (hasEducation) atsScore += 15;
  if (hasExperience) atsScore += 15;
  if (hasProjects) atsScore += 5;
  if (foundTech.size >= 4) atsScore += 10;
  atsScore = Math.min(95, atsScore);

  const missing = [];
  if (!emailMatch) missing.push('Email address not clearly detected');
  if (!phoneMatch) missing.push('Phone number not found');
  if (!linkedinMatch) missing.push('LinkedIn profile link');
  if (foundTech.size < 4) missing.push('Additional core technical skills & tools');
  if (!hasProjects) missing.push('Highlighted projects with measurable metrics');

  return {
    contactInfo: {
      fullName: fullName || '',
      email: emailMatch ? emailMatch[0] : '',
      phone: phoneMatch ? phoneMatch[0] : '',
      linkedin: linkedinMatch ? `https://${linkedinMatch[0]}` : '',
      github: githubMatch ? `https://${githubMatch[0]}` : '',
    },
    technicalSkills: Array.from(foundTech),
    softSkills: Array.from(foundSoft),
    education: hasEducation ? [{ degree: 'Degree', institution: 'University / Institute', field: 'Engineering / CS', year: '' }] : [],
    experience: hasExperience ? [{ title: 'Intern / Developer', company: 'Organization / Project', duration: '', description: '' }] : [],
    profileStrength: Math.round(atsScore * 0.9),
    atsScore,
    missingElements: missing,
    rawText: text,
  };
};

/* ─── Main analyzeResume ───────────────────────────────────────────────── */
const analyzeResume = async (fileBuffer, mimeType) => {
  /* 1. Extract text */
  let rawText = '';
  try {
    rawText = await extractText(fileBuffer, mimeType);
  } catch (e) {
    console.error('Text extraction error:', e.message);
    throw new Error(`Failed to read resume file: ${e.message}`);
  }

  if (!rawText || rawText.trim().length < 15) {
    throw new Error('No readable text found in the uploaded file. Please ensure the document is not an empty or scanned image file.');
  }

  /* 2. Build prompt for AI */
  const truncatedText = rawText.slice(0, 4000);
  const prompt = `You are an expert ATS resume analyzer. Analyze the resume and return ONLY a valid JSON object with NO markdown fences, NO explanations, just raw JSON.

Schema (fill all fields):
{"contactInfo":{"fullName":"","email":"","phone":"","linkedin":""},"technicalSkills":[],"softSkills":[],"education":[{"degree":"","institution":"","field":"","year":""}],"experience":[{"title":"","company":"","duration":"","description":""}],"profileStrength":0,"atsScore":0,"missingElements":[]}

Rules:
- technicalSkills: ALL technical skills, languages, tools, frameworks found in the resume
- softSkills: communication, teamwork, leadership etc.
- profileStrength: 0-100 based on completeness
- atsScore: 0-100 based on keyword density and structure
- missingElements: what is missing from the resume
- Use empty string or [] for missing data
- Return ONLY the raw JSON object

RESUME:
${truncatedText}`;

  /* 3. Call AI with automatic fallback to heuristic parser */
  let parsed = null;
  try {
    const rawResponse = await callAI(prompt, 4096);
    parsed = tryParseJSON(rawResponse);
  } catch (aiErr) {
    console.warn('AI resume analysis failed, switching to heuristic parser:', aiErr.message);
  }

  /* 4. Validate or fallback to heuristic parser */
  if (!parsed || !Array.isArray(parsed.technicalSkills) || parsed.technicalSkills.length === 0) {
    const heuristic = heuristicParseResume(rawText);
    if (!parsed) {
      parsed = heuristic;
    } else {
      // Merge heuristic detected skills with AI output
      parsed.technicalSkills = Array.from(new Set([...(parsed.technicalSkills || []), ...(heuristic.technicalSkills || [])]));
      parsed.softSkills = Array.from(new Set([...(parsed.softSkills || []), ...(heuristic.softSkills || [])]));
      if (!parsed.atsScore) parsed.atsScore = heuristic.atsScore;
      if (!parsed.profileStrength) parsed.profileStrength = heuristic.profileStrength;
      if (!parsed.contactInfo || !parsed.contactInfo.email) parsed.contactInfo = heuristic.contactInfo;
    }
  }

  // Ensure arrays and numbers are safe
  parsed.technicalSkills = Array.isArray(parsed.technicalSkills) ? parsed.technicalSkills : [];
  parsed.softSkills      = Array.isArray(parsed.softSkills)      ? parsed.softSkills      : [];
  parsed.education       = Array.isArray(parsed.education)       ? parsed.education       : [];
  parsed.experience      = Array.isArray(parsed.experience)      ? parsed.experience      : [];
  parsed.missingElements = Array.isArray(parsed.missingElements) ? parsed.missingElements : [];
  parsed.atsScore        = typeof parsed.atsScore === 'number' ? Math.round(parsed.atsScore) : 75;
  parsed.profileStrength = typeof parsed.profileStrength === 'number' ? Math.round(parsed.profileStrength) : 70;
  parsed.rawText         = rawText;

  return parsed;
};

/* ─── Step 1: Extract structured requirements from a JD ───────────────── */
const extractJDRequirements = async (jobDescription) => {
  const jdText = jobDescription || '';
  const prompt = `Extract structured requirements from this job description.
Return ONLY a valid JSON object (no markdown):
{"requiredSkills":[],"preferredSkills":[],"tools":[],"technologies":[],"softSkills":[],"educationRequirements":[],"experienceRequirements":[],"keywords":[]}

Job Description:
${jdText.slice(0, 2500)}`;

  try {
    const raw = await callAI(prompt, 2048);
    const parsed = tryParseJSON(raw);
    if (parsed && Array.isArray(parsed.requiredSkills)) return parsed;
  } catch (err) {
    console.warn('JD AI extraction failed, using heuristic extraction:', err.message);
  }

  // Fallback heuristic extraction
  const foundTech = [];
  for (const skill of TECH_SKILLS_DICTIONARY) {
    const escaped = skill.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
    const regex = new RegExp(`(^|[^a-zA-Z0-9_#+])${escaped}(?=[^a-zA-Z0-9_#+]|$)`, 'i');
    if (regex.test(jdText)) foundTech.push(skill);
  }

  return {
    requiredSkills: foundTech.slice(0, 8),
    preferredSkills: foundTech.slice(8, 15),
    tools: foundTech.filter(s => ['Git', 'Docker', 'AWS', 'Kubernetes', 'Linux', 'Jenkins'].includes(s)),
    technologies: foundTech,
    softSkills: ['Communication', 'Teamwork', 'Problem Solving'],
    educationRequirements: ['Bachelor degree or equivalent in Engineering / CS'],
    experienceRequirements: ['0-2 years relevant experience or internships'],
    keywords: foundTech.slice(0, 10),
  };
};

/* ─── Step 2: Full ATS analysis against extracted JD requirements ──────── */
const analyzeResumeAgainstJD = async (resumeText, jdRequirements) => {
  const jdContext = jdRequirements
    ? `\n\nJOB REQUIREMENTS:\n${JSON.stringify(jdRequirements)}`
    : '';

  const prompt = `You are an expert ATS Resume Analyzer.

Evaluate the resume against the job requirements and return ONLY valid raw JSON (no markdown):
{"atsScore":0,"skillMatchScore":0,"experienceScore":0,"projectScore":0,"keywordCoverageScore":0,"educationScore":0,"structureScore":0,"qualityScore":0,"matchedSkills":[],"missingSkills":[],"matchedKeywords":[],"missingKeywords":[],"strengths":[],"weaknesses":[],"recommendations":[],"resumeSections":{"contactInfo":true,"education":true,"experience":true,"skills":true,"projects":false,"certifications":false,"achievements":false},"recommendedLearningTopics":[],"recommendedInternshipDomains":[],"summary":""}

Scoring (total=100):
- skillMatchScore: 30pts (skill match)
- experienceScore: 20pts (experience relevance)
- projectScore: 15pts (project relevance)
- keywordCoverageScore: 20pts (keyword presence)
- educationScore: 5pts
- structureScore: 5pts
- qualityScore: 5pts

Return ONLY the JSON. Be objective and strict.

RESUME:
${(resumeText || '').slice(0, 3500)}${jdContext}`;

  try {
    const raw = await callAI(prompt, 4096);
    const parsed = tryParseJSON(raw);
    if (parsed && typeof parsed.atsScore === 'number') {
      return {
        atsScore:               parsed.atsScore               ?? 70,
        skillMatchScore:        parsed.skillMatchScore        ?? 20,
        experienceScore:        parsed.experienceScore        ?? 15,
        projectScore:           parsed.projectScore           ?? 10,
        keywordCoverageScore:   parsed.keywordCoverageScore   ?? 15,
        educationScore:         parsed.educationScore         ?? 5,
        structureScore:         parsed.structureScore         ?? 5,
        qualityScore:           parsed.qualityScore           ?? 5,
        matchedSkills:          parsed.matchedSkills          ?? [],
        missingSkills:          parsed.missingSkills          ?? [],
        matchedKeywords:        parsed.matchedKeywords        ?? [],
        missingKeywords:        parsed.missingKeywords        ?? [],
        strengths:              parsed.strengths              ?? [],
        weaknesses:             parsed.weaknesses             ?? [],
        recommendations:        parsed.recommendations        ?? [],
        resumeSections:         parsed.resumeSections         ?? {},
        recommendedLearningTopics:    parsed.recommendedLearningTopics    ?? [],
        recommendedInternshipDomains: parsed.recommendedInternshipDomains ?? [],
        summary:                parsed.summary                ?? '',
      };
    }
  } catch (err) {
    console.warn('ATS AI evaluation failed, using rule-based calculation:', err.message);
  }

  // Heuristic rule-based calculation
  const reqSkills = jdRequirements?.requiredSkills || [];
  const matched = reqSkills.filter(s => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(resumeText || ''));
  const missing = reqSkills.filter(s => !matched.includes(s));
  const matchRatio = reqSkills.length > 0 ? (matched.length / reqSkills.length) : 0.7;

  const skillScore = Math.round(matchRatio * 30);
  const expScore = /experience|internship/i.test(resumeText || '') ? 18 : 10;
  const projScore = /project/i.test(resumeText || '') ? 14 : 8;
  const kwScore = Math.round(matchRatio * 20);
  const totalScore = Math.min(100, Math.max(40, skillScore + expScore + projScore + kwScore + 15));

  return {
    atsScore: totalScore,
    skillMatchScore: skillScore,
    experienceScore: expScore,
    projectScore: projScore,
    keywordCoverageScore: kwScore,
    educationScore: 5,
    structureScore: 5,
    qualityScore: 5,
    matchedSkills: matched,
    missingSkills: missing,
    matchedKeywords: matched,
    missingKeywords: missing,
    strengths: ['Clear project and technical skill representation', 'Compatible candidate profile'],
    weaknesses: missing.length > 0 ? [`Missing desired skills: ${missing.slice(0, 3).join(', ')}`] : [],
    recommendations: ['Incorporate more direct keywords from the target job posting', 'Add quantifiable metrics to project accomplishments'],
    resumeSections: { contactInfo: true, education: true, experience: true, skills: true, projects: true },
    recommendedLearningTopics: missing.slice(0, 4),
    recommendedInternshipDomains: ['Software Development', 'Web Engineering'],
    summary: `Resume scored ${totalScore}% match against position requirements with strong alignment on core technical capabilities.`,
  };
};

module.exports = { analyzeResume, extractJDRequirements, analyzeResumeAgainstJD };
