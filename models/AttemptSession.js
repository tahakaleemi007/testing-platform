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
    proctor: {
      cameraStatus: {
        type: String,
        enum: ["pending", "live", "disconnected", "stopped"],
        default: "pending",
      },
      cameraUpdatedAt: { type: Date },
      cameraDisconnectCount: { type: Number, default: 0 },
      connectionHealth: {
        type: String,
        enum: ["good", "degraded", "offline"],
        default: "good",
      },
      latestFrame: { type: String, default: null },
      frameUpdatedAt: { type: Date },
      fastFrameRequestedAt: { type: Date },
      flagged: { type: Boolean, default: false },
      flags: [
        {
          flaggedAt: { type: Date, default: Date.now },
          note: { type: String, default: "" },
          flaggedBy: { type: String, default: "admin" },
          _id: false,
        },
      ],
      warnings: [
        {
          id: { type: String, required: true },
          message: { type: String, required: true },
          sentAt: { type: Date, default: Date.now },
          acknowledgedAt: { type: Date, default: null },
          _id: false,
        },
      ],
      terminated: { type: Boolean, default: false },
      terminationReason: { type: String, default: "" },
      webrtc: {
        viewerId: { type: String, default: "" },
        focusId: { type: String, default: "" },
        offerId: { type: String, default: "" },
        offer: { type: mongoose.Schema.Types.Mixed, default: null },
        answer: { type: mongoose.Schema.Types.Mixed, default: null },
        adminCandidates: { type: [mongoose.Schema.Types.Mixed], default: [] },
        studentCandidates: { type: [mongoose.Schema.Types.Mixed], default: [] },
        updatedAt: { type: Date },
      },
      videoStream: {
        streamId: { type: String, default: "" },
        requestedAt: { type: Date },
        mimeType: { type: String, default: "" },
        initChunk: {
          seq: { type: Number },
          data: { type: String },
        },
        chunks: [
          {
            seq: { type: Number, required: true },
            data: { type: String, required: true },
            at: { type: Date, default: Date.now },
            _id: false,
          },
        ],
        updatedAt: { type: Date },
      },
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

attemptSessionSchema.index({ examId: 1, email: 1, status: 1 });
attemptSessionSchema.index({ status: 1, startedAt: -1 });

module.exports = mongoose.model("AttemptSession", attemptSessionSchema);
