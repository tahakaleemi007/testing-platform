require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const Exam = require("./models/Test");

async function seedSqlQuiz() {
  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    console.error("MONGO_URI is not set in .env");
    process.exit(1);
  }

  const quizPath = path.join(__dirname, "sql-quiz.json");
  const questions = JSON.parse(fs.readFileSync(quizPath, "utf-8"));

  await mongoose.connect(mongoUri);
  console.log("Connected to MongoDB");

  const quizPayload = {
    username: "admin",
    name: "SQL Fundamentals Quiz",
    description:
      "20-question SQL assessment covering SELECT, JOINs, aggregations, keys, indexes, transactions, and window functions.",
    date: new Date(),
    json: JSON.stringify(questions),
    overallDuration: 20,
    uniqueCode: "SQL2026",
    Rules:
      "Stay in fullscreen mode, complete all 20 questions within 20 minutes, and enter unique code SQL2026 before submitting.",
    cheatCount: 3,
    AllowingKeyboard: true,
    isLive: true,
  };

  const exam = await Exam.findOneAndUpdate(
    { name: quizPayload.name },
    { $set: quizPayload },
    { upsert: true, new: true, runValidators: true }
  );

  console.log(`Seeded "${exam.name}" (${questions.length} questions, code: ${exam.uniqueCode}, live: ${exam.isLive})`);
  await mongoose.disconnect();
}

seedSqlQuiz().catch((err) => {
  console.error("Failed to seed SQL quiz:", err);
  process.exit(1);
});
