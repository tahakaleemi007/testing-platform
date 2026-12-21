require("dotenv").config();
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const User = require("./models/User");

async function seedAdmin() {
  const mongoUri = process.env.MONGO_URI;
  const adminPassword = process.env.ADMIN_PASSWORD;

  if (!mongoUri) {
    console.error("MONGO_URI is not set in environment.");
    process.exit(1);
  }
  if (!adminPassword || typeof adminPassword !== "string" || adminPassword.length < 8) {
    console.error("ADMIN_PASSWORD must be set in environment and at least 8 characters long.");
    process.exit(1);
  }

  await mongoose.connect(mongoUri);
  console.log("Connected to MongoDB");

  const hashedPassword = await bcrypt.hash(adminPassword, 12);
  await User.findOneAndUpdate(
    { username: "admin" },
    { $set: { username: "admin", password: hashedPassword } },
    { upsert: true, new: true, runValidators: true }
  );

  console.log('Seeded single admin account ("admin") successfully.');
  await mongoose.disconnect();
}

seedAdmin().catch((err) => {
  console.error("Failed to seed admin:", err);
  process.exit(1);
});
