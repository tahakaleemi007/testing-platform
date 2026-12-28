const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadScript1InVm({ quizVisible = false, domInputs = [] } = {}) {
  const code = fs.readFileSync(path.join(__dirname, "../public/script1.js"), "utf-8");
  const elements = new Map();

  function makeEl(id, initialDisplay = "") {
    return {
      id,
      value: "",
      textContent: "",
      innerHTML: "",
      className: "",
      style: { display: initialDisplay },
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener() {},
      querySelectorAll() { return []; },
    };
  }

  elements.set("quiz-section", makeEl("quiz-section", quizVisible ? "block" : "none"));
  elements.set("setup-container", makeEl("setup-container", quizVisible ? "none" : "block"));
  elements.set("fs-exit-overlay", makeEl("fs-exit-overlay", "none"));
  elements.set("submit-retry-overlay", makeEl("submit-retry-overlay", "none"));
  elements.set("submit-retry-msg", makeEl("submit-retry-msg", ""));
  elements.set("name", makeEl("name"));
  elements.set("branch", makeEl("branch"));
  elements.set("year", { ...makeEl("year"), value: "2" });
  elements.set("email", makeEl("email"));
  elements.set("unique-code", makeEl("unique-code"));

  const storage = new Map();
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    URLSearchParams,
    Audio: function () {
      return { play: async () => {} };
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    sessionStorage: {
      setItem() {},
      getItem: () => null,
    },
    document: {
      fullscreenElement: null,
      getElementById: (id) => {
        if (!elements.has(id)) elements.set(id, makeEl(id));
        return elements.get(id);
      },
      querySelectorAll: (sel) => {
        if (sel.startsWith('input[name="q')) return domInputs;
        return [];
      },
      querySelector: () => makeEl("q"),
      addEventListener() {},
      exitFullscreen: async () => {},
      documentElement: {},
    },
    window: {
      location: { search: "", href: "" },
      addEventListener() {},
      ProctorClient: {
        hasLiveTrack: () => true,
        setPaused() {},
        stop() {},
      },
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
    }),
    alert() {},
  };

  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return { sandbox, elements };
}

describe("Student exam client safety (script1.js)", () => {
  it("preserves restored userAnswers when getUserAnswer() runs before question DOM renders", () => {
    const { sandbox } = loadScript1InVm({ quizVisible: false, domInputs: [] });

    vm.runInContext(
      `
      questions = [
        { question: "Q1?", a: "1", b: "2", correct: ["b"] },
        { question: "Q2?", a: "3", b: "4", correct: ["a"] }
      ];
      index = 0;
      userAnswers = [["b"], ["a"]];
      getUserAnswer();
    `,
      sandbox
    );

    const preserved = vm.runInContext("JSON.stringify(userAnswers)", sandbox);
    assert.deepEqual(JSON.parse(preserved), [["b"], ["a"]]);
  });

  it("updates userAnswers only when #quiz-section is visible and matching inputs exist", () => {
    const { sandbox } = loadScript1InVm({
      quizVisible: true,
      domInputs: [
        { value: "a", checked: false },
        { value: "b", checked: true },
      ],
    });

    vm.runInContext(
      `
      questions = [{ question: "Q1?", a: "1", b: "2", correct: ["b"] }];
      index = 0;
      userAnswers = [[]];
      getUserAnswer();
    `,
      sandbox
    );

    const updated = vm.runInContext("JSON.stringify(userAnswers)", sandbox);
    assert.deepEqual(JSON.parse(updated), [["b"]]);
  });

  it("enforces zero tolerance when totalCheatCount === 0", () => {
    const { sandbox } = loadScript1InVm();
    const zeroLimitFirst = vm.runInContext(
      `
      totalCheatCount = 0;
      [isCheatLimitReached(0), isCheatLimitReached(1)];
    `,
      sandbox
    );
    assert.deepEqual(Array.from(zeroLimitFirst), [false, true]);

    const normalLimit = vm.runInContext(
      `
      totalCheatCount = 3;
      [isCheatLimitReached(2), isCheatLimitReached(3)];
    `,
      sandbox
    );
    assert.deepEqual(Array.from(normalLimit), [false, true]);
  });

  it("reconciles newer local draft answers on resume without losing unchecked choices", () => {
    const { sandbox } = loadScript1InVm();
    const merged = vm.runInContext(
      `
      questions = [{ question: "Q1" }, { question: "Q2" }];
      JSON.stringify(
        mergeResumedDraftAnswers(
          [["b"], ["a"]],
          { answers: [[], ["c"]], savedAt: 2000 },
          1000
        )
      );
    `,
      sandbox
    );
    assert.deepEqual(JSON.parse(merged), [[], ["c"]]);
  });
});
