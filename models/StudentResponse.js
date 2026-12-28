const mongoose = require("mongoose");

const questionBreakdownSchema = new mongoose.Schema(
  {
    questionIndex: { type: Number, required: true },
    question: { type: String, required: true },
    options: {
      a: { type: String },
      b: { type: String },
      c: { type: String },
      d: { type: String },
    },
    selectedAnswer: { type: [String], default: [] },
    correctAnswer: { type: [String], default: [] },
    status: {
      type: String,
      enum: ["correct", "wrong", "skipped"],
      required: true,
    },
    marksAwarded: { type: Number, default: 0 },
    maxMarks: { type: Number, default: 1 },
    timeSpentSeconds: { type: Number, default: 0 },
  },
  { _id: false }
);

const studentResponseSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    candidateId: {
      type: String,
      trim: true,
      default: "",
    },
    branch: {
      type: String,
      required: true,
      trim: true,
    },
    year: {
      type: Number,
      required: true,
    },
    email: {
      type: String,
      required: true,
      trim: true,
    },
    cheatCount: {
      type: Number,
      default: 0,
    },
    score: {
      type: Number,
      required: true,
      default: 0,
    },
    answers: {
      type: Array,
      default: [],
    },
    examId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Exam",
    },
    examName: {
      type: String,
      required: true,
      trim: true,
    },
    attemptDate: {
      type: Date,
    },
    timestamp: {
      type: Date,
      default: Date.now,
    },
    startedAt: {
      type: Date,
    },
    submittedAt: {
      type: Date,
    },
    totalTimeSeconds: {
      type: Number,
      default: 0,
    },
    totalQuestions: {
      type: Number,
      default: 0,
    },
    attemptedCount: {
      type: Number,
      default: 0,
    },
    correctCount: {
      type: Number,
      default: 0,
    },
    wrongCount: {
      type: Number,
      default: 0,
    },
    skippedCount: {
      type: Number,
      default: 0,
    },
    marksScored: {
      type: Number,
      default: 0,
    },
    totalMarks: {
      type: Number,
      default: 0,
    },
    percentage: {
      type: Number,
      default: 0,
    },
    submissionReason: {
      type: String,
      default: "Manual submission",
    },
    proctorSummary: {
      flagged: { type: Boolean, default: false },
      flags: [
        {
          flaggedAt: { type: Date },
          note: { type: String, default: "" },
          flaggedBy: { type: String, default: "admin" },
          _id: false,
        },
      ],
      terminatedByAdmin: { type: Boolean, default: false },
      terminationReason: { type: String, default: "" },
      cameraDisconnectCount: { type: Number, default: 0 },
    },
    questionBreakdown: {
      type: [questionBreakdownSchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

studentResponseSchema.index({ examName: 1, submittedAt: -1 });
studentResponseSchema.index({ email: 1 });
studentResponseSchema.index({ marksScored: -1 });
studentResponseSchema.index({ totalTimeSeconds: 1 });
studentResponseSchema.index({ createdAt: -1 });

module.exports = mongoose.model("StudentResponse", studentResponseSchema);
