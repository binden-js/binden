process.once("message", () => process.send("valid"));
process.once("disconnect", () => {
  process.exitCode = 1;
});
process.send("ready");
