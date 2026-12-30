// Pure photo-preparation helpers: aspect-ratio-preserving downscaling and
// data-URL parsing/round-tripping.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fitDimensions, parseDataUrl, PHOTO_MAX_EDGE, toDataUrl } from "../src/services/photo.js";

describe("fitDimensions", () => {
  it("scales landscape and portrait photos so the longest edge equals maxEdge", () => {
    assert.deepEqual(fitDimensions(4032, 3024, 1024), { width: 1024, height: 768 });
    assert.deepEqual(fitDimensions(3024, 4032, 1024), { width: 768, height: 1024 });
    assert.deepEqual(fitDimensions(2048, 2048), { width: PHOTO_MAX_EDGE, height: PHOTO_MAX_EDGE });
  });

  it("never upscales images already within maxEdge", () => {
    assert.deepEqual(fitDimensions(800, 600, 1024), { width: 800, height: 600 });
    assert.deepEqual(fitDimensions(1024, 768, 1024), { width: 1024, height: 768 });
  });

  it("clamps extreme aspect ratios to at least 1 pixel", () => {
    assert.deepEqual(fitDimensions(10000, 1, 1024), { width: 1024, height: 1 });
  });

  it("rejects zero, negative, or non-finite dimensions", () => {
    for (const [w, h] of [
      [0, 100],
      [100, 0],
      [-50, 100],
      [NaN, 100],
      [Infinity, 100],
    ]) {
      assert.throws(() => fitDimensions(w!, h!), /Could not read photo dimensions/);
    }
  });
});

describe("parseDataUrl / toDataUrl", () => {
  it("round-trips supported image data URLs", () => {
    const img = parseDataUrl("data:image/jpeg;base64,/9j/4AAQSkZJRg==");
    assert.deepEqual(img, { mediaType: "image/jpeg", base64: "/9j/4AAQSkZJRg==" });
    assert.equal(toDataUrl(img), "data:image/jpeg;base64,/9j/4AAQSkZJRg==");

    const png = parseDataUrl("data:image/png;base64,iVBORw0KGgo=");
    assert.equal(png.mediaType, "image/png");
  });

  it("rejects unsupported MIME types or empty payloads", () => {
    for (const bad of [
      "",
      "data:image/jpeg;base64,",
      "data:text/plain;base64,SGVsbG8=",
      "not-a-data-url",
    ]) {
      assert.throws(() => parseDataUrl(bad), /Could not encode that photo/);
    }
  });
});
