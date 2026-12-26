const mongoose = require("mongoose");

const attemptSessionSchema = new mongoose.Schema(
  {
    attemptToken: {
      type: String,
      required: true,
    },
    examId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Exam",
      required: true,
    },
    examName: {
      type: String,
      required: true,
      trim: true,
    },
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
    startedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    submittedAt: {
      type: Date,
    },
    lastSavedAt: {
      type: Date,
      default: Date.now,
    },
    activeQuestionIndex: {
      type: Number,
      default: 0,
    },
    activeQuestionEnteredAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    questionTimeMs: {
      type: [Number],
      default: [],
    },
    answers: {
      type: Array,
      default: [],
    },
    cheatCount: {
      type: Number,
      default: 0,
    },
    status: {
      type: String,
      enum: ["in_progress", "submitted"],
      default: "in_progress",
    },
    studentResponseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "StudentResponse",
    },
  },
  {
    timestamps: true,
  }
);

attemptSessionSchema.index({ examId: 1, email: 1, status: 1 });
attemptSessionSchema.index({ status: 1, startedAt: -1 });

module.exports = mongoose.model("AttemptSession", attemptSessionSchema);
