const express = require("express");
const Exam = require("../models/Test");
const { requireAdmin } = require("./auth");

const router = express.Router();

router.get("/:username", requireAdmin, async (req, res) => {
  try {
    const exams = await Exam.find({ username: req.params.username }).sort({ date: -1 });
    if (!exams || exams.length === 0) {
      return res.status(404).json({ message: "Not found" });
    }
    return res.json(exams);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

module.exports = router;
