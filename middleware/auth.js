const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/User');

const protect = async (req, res, next) => {
  let token;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith('Bearer')
  ) {
    try {
      token = req.headers.authorization.split(' ')[1];

      if (!token) {
        return res.status(401).json({ message: 'Not authorized, token missing' });
      }

      const secrets = [
        process.env.JWT_SECRET,
        'InternGuideAI_SuperSecretKey_2024_ChangeInProd_xK9mP3qR7vL2nW8',
        'interguide_super_secret_jwt_key_2024',
      ].filter(Boolean);

      let decoded = null;
      let verifyErr = null;

      for (const s of secrets) {
        try {
          decoded = jwt.verify(token, s);
          break;
        } catch (e) {
          verifyErr = e;
          if (e.name === 'TokenExpiredError') break; // token expired, no need to check other secrets
        }
      }

      if (!decoded) {
        return res.status(401).json({
          message: verifyErr?.name === 'TokenExpiredError' 
            ? 'Token expired. Please log in again.' 
            : 'Not authorized, token invalid or expired',
          error: verifyErr?.message
        });
      }

      // Check if MongoDB is currently connected
      if (mongoose.connection.readyState !== 1) {
        return res.status(503).json({
          message: 'Database is currently offline. Please check MongoDB connection.'
        });
      }

      req.user = await User.findById(decoded.id).select('-password');
      if (!req.user) {
        return res.status(401).json({ message: 'User session not found. Please log in again.' });
      }

      return next();
    } catch (error) {
      return res.status(401).json({
        message: 'Not authorized, token invalid or expired',
        error: error.message
      });
    }
  }

  return res.status(401).json({ message: 'Not authorized, no token provided' });
};

module.exports = { protect };
