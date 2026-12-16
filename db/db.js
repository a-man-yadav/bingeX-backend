const mongoose = require('mongoose');

const connectDB = async () => {
  const mongoUri = process.env.MONGOURI;

  if (!mongoUri) {
    console.error('MongoDB connection error: MONGOURI is not defined in .env');
    process.exit(1);
  }

  try {
    const conn = await mongoose.connect(mongoUri);
    console.log(`MongoDB connected: ${conn.connection.host}`);
    return conn;
  } catch (error) {
    console.error(`MongoDB connection error: ${error.message}`);
    process.exit(1);
  }
};

module.exports = connectDB;
