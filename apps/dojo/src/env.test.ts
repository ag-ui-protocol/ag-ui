import assert from "node:assert/strict";
import test from "node:test";
import getEnvVars from "./env";

test("Pi base URLs omit trailing slashes and retain a configured path prefix", (t) => {
  const original = process.env.PI_URL;
  t.after(() => {
    if (original === undefined) delete process.env.PI_URL;
    else process.env.PI_URL = original;
  });
  for (const [input, expected] of [
    ["http://localhost:8032", "http://localhost:8032"],
    ["http://localhost:8032/", "http://localhost:8032"],
    ["http://localhost:8032/pi///", "http://localhost:8032/pi"],
  ]) {
    process.env.PI_URL = input;
    assert.equal(getEnvVars().piUrl, expected);
  }
  delete process.env.PI_URL;
  assert.equal(getEnvVars().piUrl, "http://localhost:8032");
});
