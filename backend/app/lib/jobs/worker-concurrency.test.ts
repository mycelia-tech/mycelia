import { expect } from "@std/expect";
import {
  assertWorkerConcurrency,
  getAvailableForceStartSlots,
  getWorkerConcurrencyCap,
  getWorkerConcurrencyRange,
  normalizeWorkerConcurrency,
} from "./worker-concurrency.ts";
import { zWorkerConfig } from "@myceliasdk/config.ts";

Deno.test("legacy worker config defaults concurrency to one", () => {
  expect(zWorkerConfig.parse({ paused: false }).concurrency).toBe(1);
});

Deno.test("worker concurrency defaults to one and clamps legacy values", () => {
  expect(normalizeWorkerConcurrency("summarization", undefined)).toBe(1);
  expect(normalizeWorkerConcurrency("summarization", 99)).toBe(8);
});

Deno.test("transcription runtime can use provider-aware parallel slots", () => {
  expect(getWorkerConcurrencyCap("transcription")).toBe(8);
  expect(normalizeWorkerConcurrency("transcription", 8)).toBe(8);
  expect(assertWorkerConcurrency("transcription", 2)).toBe(2);
});

Deno.test("sequence creation is serialized while recognition remains parallel", () => {
  const type = "transcription_sequence_creator";
  expect(getWorkerConcurrencyRange(type)).toEqual({ min: 1, max: 1 });
  expect(normalizeWorkerConcurrency(type, 8)).toBe(1);
  expect(() => assertWorkerConcurrency(type, 2)).toThrow();
});

Deno.test("timeline histogram rebuild is always single-threaded", () => {
  expect(getWorkerConcurrencyRange("histRecalculation")).toEqual({
    min: 1,
    max: 1,
  });
  expect(normalizeWorkerConcurrency("histRecalculation", 8)).toBe(1);
  expect(() => assertWorkerConcurrency("histRecalculation", 2)).toThrow();
});

Deno.test("worker concurrency accepts the general one through eight range", () => {
  expect(getWorkerConcurrencyRange("summarization")).toEqual({
    min: 1,
    max: 8,
  });
  expect(assertWorkerConcurrency("summarization", 1)).toBe(1);
  expect(assertWorkerConcurrency("summarization", 8)).toBe(8);
  expect(() => assertWorkerConcurrency("summarization", 0)).toThrow();
  expect(() => assertWorkerConcurrency("summarization", 9)).toThrow();
});

Deno.test("force start never exceeds free runtime slots", () => {
  expect(getAvailableForceStartSlots(4, 1)).toBe(3);
  expect(getAvailableForceStartSlots(2, 5)).toBe(0);
});
