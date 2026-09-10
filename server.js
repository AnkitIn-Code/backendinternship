require('dotenv').config();
const dns = require('dns');
try {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
} catch (e) {
  // fallback if environment does not allow setting custom DNS
}
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');

// Import routes
const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/user');
const skillsRoutes = require('./routes/skills');
const resumeRoutes = require('./routes/resume');
const recommendationsRoutes = require('./routes/recommendations');
const applicationsRoutes = require('./routes/applications');
const chatRoutes = require('./routes/chat');
const internshipsRoutes = require('./routes/internships');
const interviewRoutes = require('./interview/interview.routes');
const jobSearchRoutes = require('./routes/jobs');
const paymentRoutes = require('./routes/payment');
const talentdRoutes = require('./routes/talentd');

const scheduler = require('./scheduler');

const app = express();

// Increase server timeout for long-running AI API calls
app.use((req, res, next) => {
  req.setTimeout(120000); // 2 minutes for request processing
  res.setTimeout(120000);
  next();
});

// Middleware
app.use(cors({
  origin: true,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
}));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
    timestamp: new Date().toISOString()
  });
});

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/user', userRoutes);
app.use('/api/skills', skillsRoutes);
app.use('/api/resume', resumeRoutes);
app.use('/api/recommendations', recommendationsRoutes);
app.use('/api/applications', applicationsRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/internships', internshipsRoutes);

// New feature routes
app.use('/api/interview', interviewRoutes);
app.use('/api/jobs', jobSearchRoutes);
app.use('/api/payment', paymentRoutes);
app.use('/api/talentd', talentdRoutes);

// Global error handler
app.use((err, req, res, next) => {
  console.error('[Server Error]', err.stack || err.message);
  const status = err.statusCode || err.status || 500;
  res.status(status).json({
    status: 'error',
    message: err.message || 'An unexpected server error occurred'
  });
});

// Start HTTP Server first
const PORT = process.env.PORT || 5000;
const server = app.listen(PORT, () => {
  console.log(`\n🚀 InterGuide Backend running on http://localhost:${PORT}`);
  console.log(`🔗 Health Check: http://localhost:${PORT}/api/health`);
  console.log(`💼 Talentd Jobs API: http://localhost:${PORT}/api/talentd/jobs`);
});

server.setTimeout(120000);
server.keepAliveTimeout = 65000;

// Database Connection
const mongoUri = process.env.MONGODB_URI;

if (!mongoUri) {
  console.warn('\n⚠️  [MongoDB] MONGODB_URI is not configured in backend/.env');
  console.warn('👉  Please add MONGODB_URI to backend/.env (MongoDB Atlas or mongodb://localhost:27017/interguide)\n');
} else {
  console.log('⏳ Connecting to MongoDB...');
  mongoose.connect(mongoUri, {
    serverSelectionTimeoutMS: 5000,
  })
    .then(() => {
      console.log('✅ Connected to MongoDB successfully');
      try {
        scheduler.init();
      } catch (schedErr) {
        console.error('Scheduler init error:', schedErr.message);
      }
    })
    .catch((err) => {
      console.error('⚠️  MongoDB connection failed:', err.message);
      console.warn('👉  Server is running, but database features may be unavailable until MongoDB is accessible.\n');
    });
}
