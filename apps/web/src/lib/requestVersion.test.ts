import assert from "node:assert/strict";
import test from "node:test";
import { createRequestVersion } from "./requestVersion";

test("selecting a new filter invalidates older page results and action errors", () => {
  const filter = createRequestVersion();
  const loads = createRequestVersion();
  const earlierAction = filter.check();
  const earlierPage = loads.check();

  filter.advance();
  loads.advance();
  const currentPage = loads.check();

  assert.equal(earlierAction(), false);
  assert.equal(earlierPage(), false);
  assert.equal(currentPage(), true);

  loads.advance();
  assert.equal(currentPage(), false);
  assert.equal(loads.check()(), true);
});
