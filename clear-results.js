require("dotenv").config();
const mongoose = require("mongoose");
const StudentResponse = require("./models/StudentResponse");
const AttemptSession = require("./models/AttemptSession");
const CheatEvent = require("./models/CheatEvent");

async function clearResults() {
  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    console.error("MONGO_URI is not set in environment.");
    process.exit(1);
  }

  await mongoose.connect(mongoUri);
  console.log("Connected to MongoDB");
  await StudentResponse.collection.dropIndex("email_1").catch(() => {});

  const [respResult, sessionResult, cheatResult] = await Promise.all([
    StudentResponse.deleteMany({}),
    AttemptSession.deleteMany({}),
    CheatEvent.deleteMany({}),
  ]);

  console.log(
    `Cleared ${respResult.deletedCount} StudentResponse, ${sessionResult.deletedCount} AttemptSession, and ${cheatResult.deletedCount} CheatEvent record(s).`
  );
  await mongoose.disconnect();
}

clearResults().catch((err) => {
  console.error("Failed to clear results:", err);
  process.exit(1);
});
