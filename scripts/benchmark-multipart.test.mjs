import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, interval95, median } from "./benchmark-multipart.mjs";

test("multipart benchmark keeps observations paired when computing changes", () => {
  // Median of paired changes differs from the change between two medians.
  const samples = [
    [10, 20],
    [100, 20],
    [50, 51],
  ];
  const result = compare(samples);
  assert.equal(result.medianDeltaMs, 1);
  assert.ok(Math.abs(result.medianPercent - 2) < 1e-10);
  assert.equal(result.delta95Ms, null);
  assert.equal(result.percent95, null);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test("multipart benchmark uses binomial ranks for median intervals", () => {
  assert.equal(interval95([1, 2, 3, 4, 5]), null);
  assert.deepEqual(interval95([3, 5, 2, 1, 6, 4]), [1, 6]);
  const runs = Array.from({ length: 30 }, (_, i) => 30 - i);
  assert.deepEqual(interval95(runs), [10, 21]);
  assert.equal(runs[0], 30);
});
