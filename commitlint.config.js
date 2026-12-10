export default {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "type-enum": [
      2,
      "always",
      [
        "build",
        "chore",
        "ci",
        "dependencies",
        "devDependencies",
        "docs",
        "feat",
        "fix",
        "initial",
        "metadata",
        "perf",
        "refactor",
        "revert",
        "style",
        "test",
        "peerDependencies",
      ],
    ],
  },
};
